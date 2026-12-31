import argparse
import json
import hashlib
from html import escape
import math
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent
HANDOFF_FILE = ROOT / "nfl_data_handoff.json"
TEMPLATE_FILE = ROOT / "nfle26-template.htm"
STATE_FILE = ROOT / "nfl_rotation_state.json"
RECOVERY_FILE_NAME = "nfl_projection_recovery.json"
NFL_TEAMS = {
    "ARI", "ATL", "BAL", "BUF", "CAR", "CHI", "CIN", "CLE", "DAL", "DEN", "DET",
    "GB", "HOU", "IND", "JAX", "KC", "LAC", "LAR", "LV", "MIA", "MIN", "NE",
    "NO", "NYG", "NYJ", "PHI", "PIT", "SEA", "SF", "TB", "TEN", "WSH",
}

P_MULTIPLIERS = {
    "1.0": float(os.getenv("PG_PI0", "2.4")),
    "0.75": float(os.getenv("PG_PI7", "2.2")),
    "0.5": float(os.getenv("PG_PPI5", "2.0")),
    "0.25": float(os.getenv("PG_PI2", "1.66")),
    "0.0": float(os.getenv("PG_PI_X", "1.5")),
}
MARGIN_ADJUSTMENT = float(os.getenv("PG_MD", "2.0"))
THANKSGIVING_AD_WEEKS = {11, 12}
PUMPKIN_PIE_RELEASE_URL = "https://distrokid.com/hyperfollow/greggyfeeshandthephlops/pumpkin-pie-feat-g-pan?ref=release"
THANKSGIVING_RELEASE_URL = "https://distrokid.com/hyperfollow/greggyfeeshandthephlops/the-thanksgiving?ref=release"
NBA_EDGE_URL = "https://thenfledge.github.io/TheNBAEdge/index.html"
NBA_EDGE_BASKETBALL_URL = "https://thenfledge.github.io/TheNBAEdge/images/legacy-basketball.svg"
NFL_SCHEDULE_TIMEZONE = ZoneInfo("America/New_York")


def confidence_bucket(wins, games):
    percentage = wins / games if games else 0
    if percentage >= 0.8:
        return "1.0"
    if percentage >= 0.6:
        return "0.75"
    if percentage >= 0.4:
        return "0.5"
    if percentage >= 0.2:
        return "0.25"
    return "0.0"


def project_raw_score(team, opponent, stats):
    team_stats = stats[team]
    opponent_stats = stats[opponent]
    # Points per quarter over the trailing window (4 games = 16 quarters).
    team_ppqf = team_stats["pf_sum"] / (team_stats["gp"] * 4)
    opponent_ppqa = opponent_stats["pa_sum"] / (opponent_stats["gp"] * 4)
    base_score = team_ppqf + opponent_ppqa
    bucket = confidence_bucket(team_stats["wins"], team_stats["gp"])
    score = base_score * P_MULTIPLIERS[bucket]
    if float(bucket) >= 0.75:
        return score + MARGIN_ADJUSTMENT, math.ceil
    if float(bucket) <= 0.25:
        return score - MARGIN_ADJUSTMENT, math.floor
    return score, round


def project_score(team, opponent, stats):
    raw, rounder = project_raw_score(team, opponent, stats)
    return max(0, rounder(raw))


def fix_impossible_score(score):
    if score in (1, 2):
        return 3
    if score in (4, 5):
        return 6
    return score


def project_matchup(away, home, stats):
    away_raw, away_round = project_raw_score(away, home, stats)
    home_raw, home_round = project_raw_score(home, away, stats)
    away_score = fix_impossible_score(max(0, away_round(away_raw)))
    home_score = fix_impossible_score(max(0, home_round(home_raw)))
    if away_score == home_score:
        # Higher unrounded projection gets the extra point; home team wins an exact raw tie.
        if away_raw > home_raw:
            away_score = fix_impossible_score(away_score + 1)
        else:
            home_score = fix_impossible_score(home_score + 1)
    return away_score, home_score


def render_card(matchup, stats):
    away = matchup["away"]
    home = matchup["home"]
    line = escape(matchup["line"])
    total = f' O/U {matchup["ou"]}' if matchup.get("ou") is not None else ""
    if away not in stats or home not in stats or not stats[away]["gp"] or not stats[home]["gp"]:
        content = f'<p class="pending">Projection pending for {away} @ {home}; season data is not available yet.</p>'
    else:
        away_score, home_score = project_matchup(away, home, stats)
        content = (
            f'<table><tr class="projected-score"><td><b>Projected Score:</b></td>'
            f'<td><strong>{away} {away_score} - {home} {home_score}</strong></td></tr>'
            f'<tr><td><b>Final Score:</b></td>'
            f'<td><!--FINAL-SCORE-{away}-{home}--></td></tr></table>'
        )
    return (
        f'<article class="game-card" data-game="{away}-{home}">'
        f'<h2>{away} @ {home}</h2>'
        f'<p class="line">Line: {line}{total}</p>{content}</article>'
    )


def matchup_datetime(matchup):
    date_value = matchup.get("date")
    if not date_value:
        return None
    game_time = datetime.fromisoformat(str(date_value).replace("Z", "+00:00"))
    if game_time.tzinfo is None:
        game_time = game_time.replace(tzinfo=timezone.utc)
    return game_time.astimezone(NFL_SCHEDULE_TIMEZONE)


def format_game_day(game_time):
    return f"{game_time.strftime('%A')} {game_time.strftime('%b')} {game_time.day}, {game_time.year}"


def render_advertisement():
    return """<!--ADVERTISEMENT-->
<section class="ad-box" aria-label="Advertisement">
    <h2>Save on insurance with Liberty Mutual</h2>
    <p>Stop worrying and start saving with Liberty Mutual. <a href="https://www.libertymutual.com/gregpanagiotatos-fl-445190?selectedOpt=auto_home" target="_blank" rel="noopener noreferrer"><strong>Click here</strong></a> for customized coverage that fits your budget.</p>
    <p class="ad-image"><a href="https://www.libertymutual.com/gregpanagiotatos-fl-445190?selectedOpt=auto_home" target="_blank" rel="noopener noreferrer"><img src="https://blogger.googleusercontent.com/img/a/AVvXsEhJW-A8S78eGMtpVFkeRci_bw-7VWlCoeciRZcJUMWjB5DtjShq5VkTHQlfviT-NDUGojGsGqKbT8zLU4t3oS4JQoMVNmz-APnV0M1wqcPtuF2iaM8FstJqH6miChLR22EFbW1-SqAQ4n79OK1KSedBJ4Xi4AKF46QX8cfArNfGwKf5aMUxoKuOYG68SYc" alt="Liberty Mutual" loading="lazy"></a></p>
    <p>Call a licensed insurance agent at <strong>800-266-0644</strong> and mention client number <strong>445190</strong>.</p>
</section>"""


def render_nbaedge_advertisement():
    return f"""<!--NBAEDGEADVERTISEMENT-->
<section class="ad-box nba-edge-ad" data-ad-asset="nba-edge" aria-label="The NBA Edge advertisement">
    <a class="nba-edge-ad__link" href="{NBA_EDGE_URL}" target="_blank" rel="noopener noreferrer">
        <span class="nba-edge-ad__art"><img class="nba-edge-ad__ball" src="{NBA_EDGE_BASKETBALL_URL}" alt="" loading="lazy"></span>
        <span class="nba-edge-ad__copy">
            <span class="nba-edge-ad__kicker">The NBA Edge</span>
            <strong class="nba-edge-ad__headline">Get the edge every day.</strong>
            <span class="nba-edge-ad__description">As the NFL season winds down, get daily NBA game projections from Greggy the Greek's PanaGeoTech formula.</span>
            <span class="nba-edge-ad__cta">Get The NBA Edge &rarr;</span>
        </span>
    </a>
</section>"""


def render_feeshvertisement():
    return """<!--FEESHVERTISEMENT-->
<section class="ad-box" aria-label="Advertisement">
    <a href="https://open.spotify.com/artist/6fa6DV6wh6WscR3R7fWAyI" target="_blank" rel="noopener noreferrer" style="text-decoration:none; color:inherit;">
        <div style="position:relative; display:inline-block; width:100%;">
            <img src="https://thenfledge.github.io/TheNFLEdge/images/gfeesh-promo-ad.jpg" alt="Greggy Feesh Promo Banner" loading="lazy" style="width:100%; height:auto; display:block;">
            <div style="position:absolute; left:0; right:0; bottom:0; box-sizing:border-box; background:rgba(0,0,0,0.78); padding:12px 14px; color:#fff; font-size:clamp(.68rem, 2vw, 1.2rem); font-weight:bold; line-height:1.25; text-align:center; font-family:Arial, sans-serif; text-shadow:0 1px 3px #000;">
                Tired of the same old lame old songs?<br>
                Catch the latest <strong style="color:#7fff00;">FRESH FEESH</strong> music from your<br>
                new favorite artist Greggy <strong style="color:#c15cff;">FEESH</strong> and the Phlops.
            </div>
        </div>
    </a>
</section>"""


def render_thanksgiving_feeshvertisement():
    return f"""<!--FEESHVERTISEMENT-->
<section class="ad-box" data-ad-asset="5" aria-label="Greggy FEESH and the Phlops Thanksgiving releases" style="padding:0; overflow:hidden; background:#21172a; border-color:#694b28;">
    <div style="position:relative; padding-bottom:55px; background:linear-gradient(rgba(33,23,42,.72), rgba(33,23,42,.72)), url('https://thenfledge.github.io/TheNFLEdge/images/gfeesh-thanksgiving-ad.jpg') center 40% / cover;">
        <img src="https://thenfledge.github.io/TheNFLEdge/images/gfeesh-thanksgiving-ad.jpg" alt="Greggy FEESH and the Phlops celebrate Thanksgiving" loading="lazy" style="width:min(100%, 490px); height:clamp(210px, 27vw, 250px); max-width:none; object-fit:cover; object-position:center 40%; display:block;">
        <div style="position:absolute; bottom:0; left:0; right:0; display:flex; flex-wrap:wrap; justify-content:center; gap:10px; padding:22px 12px 12px; background:linear-gradient(transparent, rgba(33,23,42,.95)); font-family:Arial, sans-serif;">
            <a href="{PUMPKIN_PIE_RELEASE_URL}" target="_blank" rel="noopener noreferrer" style="flex:0 1 auto; min-width:0; padding:12px; border-radius:6px; background:#f28b21; color:#21172a; font-size:clamp(12px, 3vw, 16px); font-weight:700; text-align:center; text-decoration:none;">Pumpkin Pie (feat. G Pan)</a>
            <a href="{THANKSGIVING_RELEASE_URL}" target="_blank" rel="noopener noreferrer" style="flex:0 1 auto; min-width:0; padding:12px; border-radius:6px; background:#e46aff; color:#21172a; font-size:clamp(12px, 3vw, 16px); font-weight:700; text-align:center; text-decoration:none;">The Thanksgiving</a>
        </div>
    </div>
    <div style="padding:14px 18px; text-align:center; font-family:Arial, sans-serif;">
        <h2 style="color:#ffd700;">What's better than Thanksgiving, turkey &amp; football?</h2>
        <p style="margin:0;"><strong style="color:#8cff00;">FRESH FEESH&mdash;with a slice of Pumpkin Pie!</strong> Pre-order the latest releases from <strong style="color:#e46aff;">Greggy FEESH and the Phlops</strong>.</p>
    </div>
</section>"""


CHW_URL = "https://propropertylist.com/chw/"
CHW_HERO_URL = "https://propropertylist.com/chw/images/chw_hero.jpg"
CHW_LOGO_URL = "https://propropertylist.com/chw/images/PROProps.jpg"


def render_chw_advertisement():
    return f"""<!--CHWVERTISEMENT-->
<section class="ad-box" aria-label="Advertisement" style="padding:0; background:#0F2C59; border:1px solid #0F2C59; overflow:hidden;">
    <a href="{CHW_URL}" target="_blank" rel="noopener noreferrer" style="display:block; text-decoration:none; color:#fff;">
        <div style="background:linear-gradient(90deg, rgba(15,44,89,.97) 0%, rgba(15,44,89,.90) 55%, rgba(15,44,89,.55) 100%), url('{CHW_HERO_URL}') center/cover no-repeat, #0F2C59; padding:26px 28px; text-align:left; font-family:Arial, sans-serif;">
            <div style="display:flex; align-items:center; gap:20px; flex-wrap:wrap; margin-bottom:16px;">
                <div style="background:#fff; padding:6px 12px; border-radius:8px; flex:0 0 auto;">
                    <img src="{CHW_LOGO_URL}" alt="PRO Properties Group" loading="lazy" style="display:block; width:auto; height:56px; max-width:100%; margin:0;">
                </div>
                <div style="flex:1 1 220px;">
                    <div style="font-size:clamp(24px, 5vw, 34px); font-weight:800; line-height:1.1; color:#fff;">Own the Property.</div>
                    <div style="font-size:clamp(20px, 4vw, 28px); font-weight:700; font-style:italic; line-height:1.2; color:#8EC5FF;">Not the Headaches.</div>
                </div>
            </div>
            <div style="font-size:16px; line-height:1.45; color:#fff; margin-bottom:18px;">Property management done right, done simply &mdash; leave the hassles to the pros at <strong style="color:#8EC5FF;">PRO Properties Group</strong>.</div>
            <div style="display:block; background:#FF6B35; color:#fff; font-weight:800; font-size:17px; padding:14px 22px; border-radius:8px; text-align:center;">Get My Free Property Review &rarr;</div>
        </div>
    </a>
</section>"""


def render_week(matchups, stats, week=None):
    sections = []
    dated_matchups = [(matchup, matchup_datetime(matchup)) for matchup in matchups]
    if dated_matchups and all(game_time for _, game_time in dated_matchups):
        dated_matchups.sort(key=lambda item: item[1])
    else:
        dated_matchups = [(matchup, None) for matchup in matchups]

    game_groups = []
    for matchup, game_time in dated_matchups:
        game_day = game_time.date() if game_time else None
        if not game_groups or game_groups[-1][0] != game_day:
            game_groups.append((game_day, game_time, []))
        game_groups[-1][2].append(matchup)

    rendered_cards = 0
    for game_day, game_time, group_matchups in game_groups:
        if game_day:
            day_id = f"game-day-{game_day.isoformat()}"
            sections.append(f'<section class="game-day-group" data-game-day="{game_day.isoformat()}" aria-labelledby="{day_id}">')
            sections.append(f'<h2 class="game-day" id="{day_id}">{format_game_day(game_time)}</h2>')
        else:
            sections.append('<section class="game-day-group">')
        for matchup in group_matchups:
            sections.append(render_card(matchup, stats))
            rendered_cards += 1
            if rendered_cards % 4 == 0:
                group_number = rendered_cards // 4
                if group_number == 4:
                    sections.append(
                        render_thanksgiving_feeshvertisement()
                        if week in THANKSGIVING_AD_WEEKS
                        else render_feeshvertisement()
                    )
                elif group_number == 1:
                    sections.append(render_nbaedge_advertisement())
                elif group_number == 2:
                    sections.append(render_chw_advertisement())
                else:
                    sections.append(render_advertisement())
        sections.append('</section>')
    return "\n".join(sections)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--recovery", action="store_true")
    parser.add_argument("--season", type=int)
    parser.add_argument("--week", type=int)
    parser.add_argument("--handoff")
    args = parser.parse_args(argv)
    if args.recovery:
        if args.season is None or args.week is None or not args.handoff:
            raise ValueError("Projection recovery requires explicit --season, --week, and --handoff inputs.")
        recover_projection(args.season, args.week, Path(args.handoff))
        return
    if args.season is not None or args.week is not None or args.handoff:
        raise ValueError("--season, --week, and --handoff are only valid with --recovery.")
    if not HANDOFF_FILE.exists() or not TEMPLATE_FILE.exists():
        raise FileNotFoundError("nfl_data_handoff.json and nfle26-template.htm are required")
    data = json.loads(HANDOFF_FILE.read_text(encoding="utf-8"))
    week = int(data["target_week"])
    validate_projection_data(data, int(os.getenv("NFL_SEASON", "2026")), week)
    load_generation_state(week)
    final_html = render_projection_page(data, TEMPLATE_FILE.read_text(encoding="utf-8"), week)
    canonical_path = ROOT / f"nfle26-{week:02d}.htm"
    viewport_path = ROOT / "nfleTMP.htm"
    write_atomic(canonical_path, final_html)
    write_atomic(viewport_path, final_html)
    write_manifest(week, canonical_path)
    print(f"NFL Week {week} projections written to nfleTMP.htm and nfle26-{week:02d}.htm")


def render_projection_page(data, template, week):
    weekly_content = render_week(data["matchups"], data["team_stats"], week)
    final_html = template.replace("{{WEEK}}", str(week)).replace("<!-- GAME-CARDS -->\n            <!--ADVERTISEMENT-->", weekly_content)
    if len(re.findall(r'<article\b[^>]*class="[^"]*\bgame-card\b', final_html)) != 16:
        raise ValueError(f"Week {week} generator did not render exactly 16 game cards.")
    return final_html


def validate_projection_data(data, expected_season, expected_week):
    if (not isinstance(data, dict) or type(data.get("season")) is not int
            or type(data.get("target_week")) is not int
            or data.get("season") != expected_season or data.get("target_week") != expected_week):
        raise ValueError(f"Projection input season/week must match {expected_season} Week {expected_week}.")
    matchups = data.get("matchups")
    if not isinstance(matchups, list) or len(matchups) != 16:
        count = len(matchups) if isinstance(matchups, list) else 0
        raise ValueError(f"Week {expected_week} schedule is incomplete: expected 16 regular-season matchups, received {count}.")
    participating_teams = set()
    seen_matchups = set()
    seen_event_ids = set()
    for index, matchup in enumerate(matchups, start=1):
        if not isinstance(matchup, dict):
            raise ValueError(f"Week {expected_week} schedule game {index} is malformed.")
        away = matchup.get("away")
        home = matchup.get("home")
        if not isinstance(away, str) or not isinstance(home, str) or away not in NFL_TEAMS or home not in NFL_TEAMS or away == home:
            raise ValueError(f"Week {expected_week} schedule game {index} has invalid teams: {away!r} @ {home!r}.")
        pair = frozenset((away, home))
        if pair in seen_matchups:
            raise ValueError(f"Week {expected_week} schedule contains duplicate matchup {away} @ {home}.")
        if away in participating_teams or home in participating_teams:
            raise ValueError(f"Week {expected_week} schedule has a team participating more than once: {away} @ {home}.")
        seen_matchups.add(pair)
        participating_teams.update((away, home))
        event_id = matchup.get("event_id")
        if not isinstance(event_id, str) or not event_id.strip() or event_id in seen_event_ids:
            raise ValueError(f"Week {expected_week} schedule game {index} has a missing or duplicate event ID.")
        seen_event_ids.add(event_id)
        try:
            game_date = datetime.fromisoformat(str(matchup.get("date", "")).replace("Z", "+00:00"))
        except ValueError as error:
            raise ValueError(f"Week {expected_week} schedule game {index} has an invalid date.") from error
        if not isinstance(matchup.get("line"), str) or not matchup["line"].strip():
            raise ValueError(f"Week {expected_week} schedule game {index} is missing line data.")
        ou = matchup.get("ou")
        if ou is not None and (not isinstance(ou, (int, float)) or isinstance(ou, bool) or not math.isfinite(ou) or ou < 0):
            raise ValueError(f"Week {expected_week} schedule game {index} has invalid over/under data.")
    if len(participating_teams) != 32:
        raise ValueError(f"Week {expected_week} schedule is invalid: expected 32 distinct participating teams, found {len(participating_teams)}.")
    team_stats = data.get("team_stats")
    if not isinstance(team_stats, dict):
        raise ValueError(f"Week {expected_week} projection inputs are missing team statistics.")
    for team in participating_teams:
        stats = team_stats.get(team)
        if not isinstance(stats, dict):
            raise ValueError(f"Week {expected_week} projection inputs are invalid: usable season statistics are missing for {team}.")
        gp = stats.get("gp")
        wins = stats.get("wins")
        if (not isinstance(gp, int) or isinstance(gp, bool) or gp < 1
                or not isinstance(wins, int) or isinstance(wins, bool) or wins < 0 or wins > gp
                or not isinstance(stats.get("pf_sum"), (int, float)) or isinstance(stats.get("pf_sum"), bool) or not math.isfinite(stats["pf_sum"]) or stats["pf_sum"] < 0
                or not isinstance(stats.get("pa_sum"), (int, float)) or isinstance(stats.get("pa_sum"), bool) or not math.isfinite(stats["pa_sum"]) or stats["pa_sum"] < 0):
            raise ValueError(f"Week {expected_week} projection inputs are invalid: usable season statistics are missing for {team}.")


def recover_projection(season, week, handoff_path):
    if season < 1900 or season > 9999 or week < 1 or week > 18:
        raise ValueError("Projection recovery requires a valid season and target week from 1 through 18.")
    if season != int(os.getenv("NFL_SEASON", "2026")):
        raise ValueError(f"Projection recovery season {season} does not match NFL_SEASON.")
    state = load_recovery_state(season, week)
    data = json.loads(handoff_path.read_text(encoding="utf-8"))
    validate_projection_data(data, season, week)
    final_html = render_projection_page(data, TEMPLATE_FILE.read_text(encoding="utf-8"), week)
    canonical_path = ROOT / f"nfle26-{week:02d}.htm"
    viewport_path = ROOT / "nfleTMP.htm"
    write_atomic(canonical_path, final_html)
    write_atomic(viewport_path, final_html)
    recovery_record = {
        "schema_version": 1,
        "season": season,
        "active_week": week,
        "active_issue": canonical_path.name,
        "source_state_sha256": state["active_issue_sha256"],
        "recovered_issue_sha256": canonical_sha256(canonical_path),
        "generated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "generated_by": "manual-projection-recovery",
    }
    write_json_atomic(ROOT / RECOVERY_FILE_NAME, recovery_record)
    print(f"Recovered complete Week {week} projections without changing rotation state or archives.")


def load_recovery_state(season, week):
    state_path = ROOT / "nfl_rotation_state.json"
    if not state_path.is_file():
        raise RuntimeError("Projection recovery refused: nfl_rotation_state.json is missing.")
    state = json.loads(state_path.read_text(encoding="utf-8"))
    issue_name = f"nfle26-{week:02d}.htm"
    if state.get("schema_version") != 1 or state.get("season") != season:
        raise RuntimeError("Projection recovery refused: requested season does not match rotation state.")
    if state.get("active_week") != week or state.get("active_issue") != issue_name:
        raise RuntimeError(f"Projection recovery refused: requested Week {week} does not match active issue {state.get('active_issue')!r}.")
    issue_path = ROOT / issue_name
    heading = re.search(r"<h1>\s*Week\s+(\d+)\s+Picks\s*</h1>", issue_path.read_text(encoding="utf-8"), re.IGNORECASE) if issue_path.is_file() else None
    if not heading or int(heading.group(1)) != week:
        raise RuntimeError(f"Projection recovery refused: active canonical issue {issue_name} is missing or has a mismatched heading.")
    actual_hash = canonical_sha256(issue_path)
    if actual_hash != state.get("active_issue_sha256") and not recovery_checksum_matches(ROOT, state, actual_hash):
        raise RuntimeError("Projection recovery refused: active issue checksum does not match rotation state or a prior verified recovery.")
    return state


def recovery_checksum_matches(root, state, actual_hash):
    recovery_path = root / RECOVERY_FILE_NAME
    if not recovery_path.is_file():
        return False
    try:
        recovery = json.loads(recovery_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise RuntimeError(f"Projection recovery metadata is invalid JSON: {error}") from error
    return (
        recovery.get("schema_version") == 1
        and recovery.get("generated_by") == "manual-projection-recovery"
        and recovery.get("season") == state.get("season")
        and recovery.get("active_week") == state.get("active_week")
        and recovery.get("active_issue") == state.get("active_issue")
        and recovery.get("source_state_sha256") == state.get("active_issue_sha256")
        and recovery.get("recovered_issue_sha256") == actual_hash
    )


def load_generation_state(target_week):
    if not STATE_FILE.exists():
        raise RuntimeError("Rotation state validation failed: nfl_rotation_state.json is missing. Run npm run recover:rotation -- --week=N after verifying the canonical issue.")
    try:
        state = json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise RuntimeError(f"Rotation state validation failed: invalid JSON ({error}).") from error
    active_week = state.get("active_week")
    if state.get("schema_version") != 1 or state.get("season") != int(os.getenv("NFL_SEASON", "2026")):
        raise RuntimeError("Rotation state validation failed: unsupported schema or season mismatch.")
    if not isinstance(active_week, int) or not 1 <= active_week <= 18:
        raise RuntimeError("Rotation state validation failed: active_week must be an integer from 1 through 18.")
    if target_week != active_week + 1:
        raise RuntimeError(f"Sequential generation refused target Week {target_week} for active Week {active_week}.")
    active_issue_name = state.get("active_issue")
    if active_issue_name != f"nfle26-{active_week:02d}.htm" or not re.fullmatch(r"nfle26-[0-9]{2}\.htm", active_issue_name or ""):
        raise RuntimeError("Rotation state validation failed: active_issue is unsafe or inconsistent with active_week.")
    active_issue = ROOT / active_issue_name
    archived_issue = ROOT / "archives" / "2026" / f"nfle26-{active_week:02d}F.htm"
    expected_hash = state.get("active_issue_sha256")
    source = active_issue if active_issue.exists() else archived_issue
    source_hash = canonical_sha256(source) if source.exists() else None
    if source_hash != expected_hash and (source != active_issue or not recovery_checksum_matches(ROOT, state, source_hash)):
        raise RuntimeError("Rotation state validation failed: the recorded active issue checksum cannot be verified.")
    return state


def write_manifest(week, canonical_path):
    manifest = {
        "schema_version": 1,
        "season": int(os.getenv("NFL_SEASON", "2026")),
        "active_week": week,
        "active_issue": f"nfle26-{week:02d}.htm",
        "active_issue_sha256": canonical_sha256(canonical_path),
        "generated_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "generated_by": "rotation",
        "viewport": "nfleTMP.htm"
    }
    write_json_atomic(STATE_FILE, manifest)


def canonical_sha256(path):
    content = path.read_text(encoding="utf-8").replace("\r\n", "\n")
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def write_json_atomic(path, value):
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as handle:
        temporary_path = Path(handle.name)
        json.dump(value, handle, indent=2)
        handle.write("\n")
    try:
        temporary_path.replace(path)
    except Exception:
        temporary_path.unlink(missing_ok=True)
        raise


def write_atomic(path, content):
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as handle:
        handle.write(content)
        temporary_path = Path(handle.name)
    try:
        temporary_path.replace(path)
    except Exception:
        temporary_path.unlink(missing_ok=True)
        raise


if __name__ == "__main__":
    main()