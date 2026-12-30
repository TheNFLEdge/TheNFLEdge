const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
    copyAtomic,
    enforceSequentialTarget,
    loadAndValidateRotationState,
    parseTargetOverride,
    parseWeekHeading,
    resolveTargetWeek,
    scheduleWindows,
    sha256File,
    writeJsonAtomic,
    writeRotationState
} = require('./nfl-rotation');

const ROOT_DIR = process.cwd();
const SEASON = process.env.NFL_SEASON || '2026';
const RECOVERY_FILE_NAME = 'nfl_projection_recovery.json';
const ESPN_BASE_URL = process.env.ESPN_BASE_URL || 'https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';
const ODDS_BASE_URL = process.env.ODDS_BASE_URL || 'https://api.the-odds-api.com/v4';
const ESPN_API_KEY = process.env.ESPN_API_KEY;
const ODDS_API_KEY = process.env.ODDS_API_KEY;
const API_SPORTS_KEY = process.env.API_SPORTS_KEY;
const API_SPORTS_BASE_URL = process.env.API_SPORTS_BASE_URL || 'https://v1.american-football.api-sports.io';
const HIGHLIGHTLY_API_KEY = process.env.HIGHLIGHTLY_API_KEY;
const HIGHLIGHTLY_BASE_URL = process.env.HIGHLIGHTLY_BASE_URL;
const HIGHLIGHTLY_HOST = process.env.HIGHLIGHTLY_HOST || 'nfl-ncaa-highlights-api.p.rapidapi.com';
const configuredTimeout = Number(process.env.NFL_API_TIMEOUT_MS || 12000);
const API_TIMEOUT_MS = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 12000;
const configuredRetries = Number(process.env.NFL_API_RETRIES || 1);
const API_RETRIES = Number.isInteger(configuredRetries) && configuredRetries >= 0 ? Math.min(configuredRetries, 3) : 1;
const NFL_TEAMS = new Set([
    'ARI', 'ATL', 'BAL', 'BUF', 'CAR', 'CHI', 'CIN', 'CLE', 'DAL', 'DEN', 'DET',
    'GB', 'HOU', 'IND', 'JAX', 'KC', 'LAC', 'LAR', 'LV', 'MIA', 'MIN', 'NE',
    'NO', 'NYG', 'NYJ', 'PHI', 'PIT', 'SEA', 'SF', 'TB', 'TEN', 'WSH'
]);
async function main(mode = getMode()) {
    let successCount = 0;
    const runContext = { recordSuccess: () => { successCount += 1; } };
    let result;
    if (mode === 'refresh') result = await refreshScores(runContext);
    else if (mode === 'restore-viewport') result = restoreViewport();
    else if (mode === 'recover-rotation') result = recoverRotation();
    else if (mode === 'recover-projections') result = await recoverProjections(runContext);
    else if (mode === 'rotate') result = await rotate(runContext);
    else throw new Error(`Unsupported mode: ${mode}`);

    if (successCount === 0 && ['rotate', 'refresh', 'recover-projections'].includes(mode)) {
        throw new Error('Critical failure: every configured NFL data API failed to return valid data.');
    }
    if (mode === 'rotate' || mode === 'refresh' || mode === 'recover-projections') {
        console.log(`API diagnostics: ${successCount} successful data response(s)`);
        process.exitCode = 0;
    }
    return result;
}

async function rotate(runContext, options = {}) {
    const rootDir = options.rootDir || ROOT_DIR;
    const season = String(options.season || SEASON);
    const fetchSchedule = options.fetchEvents || fetchEvents;
    const override = options.targetWeek === undefined ? process.env.NFL_TARGET_WEEK : String(options.targetWeek);
    const { state, issuePath } = loadAndValidateRotationState(rootDir, Number(season));
    const fetchedEvents = filterEventsForSeason(await fetchSchedule(season, 2, runContext), Number(season));
    validateScheduleEventCollection(fetchedEvents, Number(season));
    const events = fetchedEvents.filter(event => {
        return new Date(event.date) >= new Date(`${season}-07-01T00:00:00Z`);
    });
    const completedEvents = events.filter(event => event.status?.type?.completed === true);
    const [activeWeekEvents, nextWeekEvents] = await Promise.all([
        fetchWeekSchedule(fetchSchedule, Number(season), state.active_week, runContext),
        fetchWeekSchedule(fetchSchedule, Number(season), state.active_week + 1, runContext)
    ]);
    const targetWeek = resolveTargetWeek({
        now: process.env.NFL_NOW_OVERRIDE || new Date(),
        events: [...events, ...activeWeekEvents, ...nextWeekEvents],
        activeWeek: state.active_week,
        override,
        leadDays: Number(process.env.NFL_WEEK_LEAD_DAYS || 3),
        graceHours: Number(process.env.NFL_WEEK_GRACE_HOURS || 12)
    });
    enforceSequentialTarget(state.active_week, targetWeek, process.env.NFL_ALLOW_NONSEQUENTIAL_RECOVERY === 'true');
    let teamStats = calculateRollingStats(completedEvents);
    const targetEvents = targetWeek === state.active_week ? activeWeekEvents : nextWeekEvents;
    let matchups = targetEvents
        .filter(event => targetWeek !== state.active_week || event.status?.type?.state === 'pre')
        .map(toMatchup);

    if (targetWeek === 1 && targetWeek !== state.active_week) {
        const [previousSeasonEvents, preseasonEvents] = await Promise.all([
            fetchSchedule(Number(season) - 1, 2, runContext),
            fetchSchedule(season, 1, runContext)
        ]);
        teamStats = buildWeekOneHistory(
            filterEventsForSeason(previousSeasonEvents, Number(season) - 1),
            filterEventsForSeason(preseasonEvents, Number(season), 1),
            Number(season)
        );
        matchups = await mergeOdds(matchups, runContext);
    }
    if (targetWeek !== state.active_week) {
        validateProjectionInputs(matchups, teamStats, targetWeek);
    }

    const canonicalHtml = fs.readFileSync(issuePath, 'utf8');
    let scoreResults = scoreResultsFromEvents(completedEvents);
    console.log(`Diagnostics: ${completedEvents.length} completed ESPN events, ${scoreResults.size} score results built`);
    let finalizedHtml = annotateHtml(canonicalHtml, scoreResults);
    if (!isCompleteCanonical(finalizedHtml)) {
        const missingBeforeFallback = missingMatchups(finalizedHtml);
        console.log(`Diagnostics: missing after ESPN pass (${missingBeforeFallback.length}): ${missingBeforeFallback.join(', ')}`);
        const fallbackResults = await fetchFallbackScores(finalizedHtml, runContext);
        console.log(`Diagnostics: fallback providers returned ${fallbackResults.size} matched result(s)`);
        scoreResults = mergeScoreResults(scoreResults, fallbackResults);
        finalizedHtml = annotateHtml(canonicalHtml, scoreResults);
        const missingAfterFallback = missingMatchups(finalizedHtml);
        console.log(`Diagnostics: missing after fallback pass (${missingAfterFallback.length}): ${missingAfterFallback.join(', ')}`);
    }
    if (targetWeek === state.active_week || !isCompleteCanonical(finalizedHtml)) {
        writeViewportFromCanonical(canonicalHtml, completedEvents, rootDir);
        throw new Error(`Active Week ${state.active_week} is not complete; no archive or next-week generation was performed.`);
    }
    writeAtomic(issuePath, finalizedHtml);
    const finalizedState = {
        ...state,
        active_issue_sha256: sha256File(issuePath),
        generated_at: new Date().toISOString(),
        generated_by: 'finalize'
    };
    writeJsonAtomic(path.join(rootDir, 'nfl_rotation_state.json'), finalizedState);

    if (targetWeek === 1) {
        const handoff = {
            season: Number(season),
            active_week: state.active_week,
            target_week: targetWeek,
            target_week_source: process.env.NFL_TARGET_WEEK ? 'override' : 'date',
            generated_at: new Date().toISOString(),
            mode: 'rotate',
            model: 'week1-five-game-variant',
            matchups,
            team_stats: teamStats
        };
        writeJsonAtomic(path.join(rootDir, 'nfl_data_handoff.json'), handoff);
        console.log(`NFL Week 1 data ready: ${matchups.length} matchups, ${Object.keys(teamStats).length} teams with five-game samples`);
        return;
    }

    const handoff = {
        season: Number(season),
        active_week: state.active_week,
        target_week: targetWeek,
        target_week_source: process.env.NFL_TARGET_WEEK ? 'override' : 'date',
        generated_at: new Date().toISOString(),
        mode: 'rotate',
        resolver: {
            now: new Date(process.env.NFL_NOW_OVERRIDE || Date.now()).toISOString(),
            lead_days: Number(process.env.NFL_WEEK_LEAD_DAYS || 3),
            grace_hours: Number(process.env.NFL_WEEK_GRACE_HOURS || 12)
        },
        matchups,
        team_stats: teamStats
    };

    writeJsonAtomic(path.join(rootDir, 'nfl_data_handoff.json'), handoff);
    console.log(`NFL data ready: week ${targetWeek}, ${matchups.length} matchups, ${Object.keys(teamStats).length} teams`);
}

function parseRecoveryArguments(argv = process.argv) {
    const values = {};
    for (const argument of argv) {
        const match = /^--(season|week)=(.+)$/.exec(argument);
        if (match) values[match[1]] = match[2];
    }
    if (!/^\d{4}$/.test(values.season || '')) {
        throw new Error('Projection recovery requires an explicit --season=YYYY argument.');
    }
    if (!/^\d+$/.test(values.week || '') || Number(values.week) < 1 || Number(values.week) > 18) {
        throw new Error('Projection recovery requires an explicit --week=NN argument from 1 through 18.');
    }
    return { season: Number(values.season), week: Number(values.week) };
}

async function recoverProjections(runContext, options = {}) {
    const rootDir = options.rootDir || ROOT_DIR;
    const { season, week } = options.season && options.week
        ? { season: Number(options.season), week: Number(options.week) }
        : parseRecoveryArguments(options.argv || process.argv.slice(2));
    if (!Number.isInteger(season) || season < 1900 || season > 9999 || !Number.isInteger(week) || week < 1 || week > 18) {
        throw new Error('Projection recovery requires a valid explicit season and target week from 1 through 18.');
    }

    const { state } = loadAndValidateRotationState(rootDir, season);
    if (state.active_week !== week || state.active_issue !== `nfle26-${String(week).padStart(2, '0')}.htm`) {
        throw new Error(`Projection recovery refused: requested ${season} Week ${week}, but rotation state is ${state.season} Week ${state.active_week} (${state.active_issue}).`);
    }

    const fetchSchedule = options.fetchEvents || fetchEvents;
    const events = filterEventsForSeason(await fetchSchedule(season, 2, runContext), season);
    validateScheduleEventCollection(events, season);
    const weekEvents = await fetchWeekSchedule(fetchSchedule, season, week, runContext);
    const matchups = weekEvents.map(toMatchup);
    const completedEvents = events.filter(isCompleted);
    let teamStats = calculateRollingStats(completedEvents);
    if (week === 1) {
        const [previousSeasonEvents, preseasonEvents] = await Promise.all([
            fetchSchedule(season - 1, 2, runContext),
            fetchSchedule(season, 1, runContext)
        ]);
        teamStats = buildWeekOneHistory(
            filterEventsForSeason(previousSeasonEvents, season - 1),
            filterEventsForSeason(preseasonEvents, season, 1),
            season
        );
    }
    const enrichedMatchups = await (options.mergeOdds || mergeOdds)(matchups, runContext);
    validateProjectionInputs(enrichedMatchups, teamStats, week);

    const handoff = { season, target_week: week, matchups: enrichedMatchups, team_stats: teamStats };
    if (options.generate) {
        await options.generate({ handoff, rootDir, season, week });
        return;
    }
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'nfl-projection-recovery-'));
    try {
        const handoffPath = path.join(temporaryDirectory, 'handoff.json');
        fs.writeFileSync(handoffPath, `${JSON.stringify(handoff)}\n`, 'utf8');
        const python = process.env.PYTHON || 'python';
        const generated = spawnSync(python, [
            path.join(rootDir, 'nfl-projection.py'),
            '--recovery',
            `--season=${season}`,
            `--week=${week}`,
            `--handoff=${handoffPath}`
        ], {
            cwd: rootDir,
            env: { ...process.env, NFL_SEASON: String(season) },
            encoding: 'utf8'
        });
        if (generated.error) throw generated.error;
        if (generated.stdout) process.stdout.write(generated.stdout);
        if (generated.stderr) process.stderr.write(generated.stderr);
        if (generated.status !== 0) {
            throw new Error(`Projection recovery generator failed with exit code ${generated.status}.`);
        }
    } finally {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
    console.log(`Recovered complete ${season} Week ${week} projection; rotation state and archives were not changed.`);
}

function weekScheduleEvents(events, season, week) {
    if (!Array.isArray(events)) throw new Error(`Week ${week} schedule is invalid: provider response is not an event list.`);
    const candidates = events.filter(event => Number(event.week?.number) === week);
    for (const event of candidates) {
        const eventSeason = Number(event.season?.year);
        const seasonType = Number(event.season?.type);
        if (Number.isFinite(eventSeason) && eventSeason !== season) {
            throw new Error(`Week ${week} schedule contains an event from season ${eventSeason}, not ${season}.`);
        }
        if (Number.isFinite(seasonType) && seasonType !== 2) {
            throw new Error(`Week ${week} schedule contains a non-regular-season event (season type ${seasonType}).`);
        }
    }
    return candidates;
}

async function fetchWeekSchedule(fetchSchedule, season, week, runContext) {
    const events = filterEventsForSeason(await fetchSchedule(season, 2, runContext, week), season);
    validateScheduleEventCollection(events, season);
    return weekScheduleEvents(events, season, week);
}

function filterEventsForSeason(events, season, seasonType = 2) {
    if (!Array.isArray(events)) return events;
    const filtered = events.filter(event => {
        const eventSeason = Number(event?.season?.year);
        const eventSeasonType = Number(event?.season?.type);
        return (!Number.isFinite(eventSeason) || eventSeason === Number(season))
            && (!Number.isFinite(eventSeasonType) || eventSeasonType === Number(seasonType));
    });
    const ignoredCount = events.length - filtered.length;
    if (ignoredCount > 0) {
        console.warn(`Ignoring ${ignoredCount} schedule event(s) outside NFL season ${season}, season type ${seasonType}.`);
    }
    return filtered;
}

function validateScheduleEventCollection(events, season) {
    if (!Array.isArray(events)) throw new Error('NFL schedule is invalid: provider response is not an event list.');
    for (const [index, event] of events.entries()) {
        if (!event || typeof event !== 'object') {
            throw new Error(`NFL schedule is invalid: event ${index + 1} is malformed.`);
        }
        const week = Number(event.week?.number);
        if (!Number.isInteger(week) || week < 1 || week > 18) {
            throw new Error(`NFL schedule is invalid: event ${index + 1} has an invalid regular-season week.`);
        }
        if (!Number.isFinite(new Date(event.date).valueOf())) {
            throw new Error(`NFL schedule is invalid: event ${index + 1} has an invalid date.`);
        }
        const eventSeason = Number(event.season?.year);
        const seasonType = Number(event.season?.type);
        if (Number.isFinite(eventSeason) && eventSeason !== season) {
            throw new Error(`NFL schedule is invalid: event ${index + 1} belongs to season ${eventSeason}, not ${season}.`);
        }
        if (event.source === 'api-sports-schedule' && seasonType !== 2) {
            throw new Error(`NFL schedule is invalid: API-Sports event ${index + 1} is not marked as regular-season.`);
        }
        if (Number.isFinite(seasonType) && seasonType !== 2) {
            throw new Error(`NFL schedule is invalid: event ${index + 1} is not a regular-season game.`);
        }
    }
}

function validateProjectionInputs(matchups, teamStats, week) {
    if (!Array.isArray(matchups) || matchups.length !== 16) {
        throw new Error(`Week ${week} schedule is incomplete: expected 16 regular-season matchups, received ${Array.isArray(matchups) ? matchups.length : 0}.`);
    }
    const participatingTeams = new Set();
    const seenMatchups = new Set();
    const seenEventIds = new Set();
    for (const [index, matchup] of matchups.entries()) {
        const away = String(matchup?.away || '').toUpperCase();
        const home = String(matchup?.home || '').toUpperCase();
        const key = [away, home].sort().join('_');
        if (!NFL_TEAMS.has(away) || !NFL_TEAMS.has(home) || away === home) {
            throw new Error(`Week ${week} schedule game ${index + 1} has invalid teams: ${away || '?'} @ ${home || '?'}.`);
        }
        if (seenMatchups.has(key)) throw new Error(`Week ${week} schedule contains duplicate matchup ${away} @ ${home}.`);
        if (participatingTeams.has(away) || participatingTeams.has(home)) {
            throw new Error(`Week ${week} schedule has a team participating more than once: ${away} @ ${home}.`);
        }
        seenMatchups.add(key);
        participatingTeams.add(away);
        participatingTeams.add(home);
        if (typeof matchup.event_id !== 'string' || !matchup.event_id.trim() || seenEventIds.has(matchup.event_id)) {
            throw new Error(`Week ${week} schedule game ${index + 1} has a missing or duplicate event ID.`);
        }
        seenEventIds.add(matchup.event_id);
        if (!Number.isFinite(new Date(matchup.date).valueOf())) {
            throw new Error(`Week ${week} schedule game ${index + 1} has an invalid date.`);
        }
        if (typeof matchup.line !== 'string' || !matchup.line.trim()) {
            throw new Error(`Week ${week} schedule game ${index + 1} is missing line data.`);
        }
        if (matchup.ou !== null && matchup.ou !== undefined
            && (typeof matchup.ou !== 'number' || !Number.isFinite(matchup.ou) || matchup.ou < 0)) {
            throw new Error(`Week ${week} schedule game ${index + 1} has invalid over/under data.`);
        }
    }
    if (participatingTeams.size !== 32) {
        throw new Error(`Week ${week} schedule is invalid: expected 32 distinct participating teams, found ${participatingTeams.size}.`);
    }
    for (const team of participatingTeams) {
        const stats = teamStats?.[team];
        if (!stats || !Number.isInteger(stats.gp) || stats.gp < 1
            || !Number.isFinite(stats.pf_sum) || stats.pf_sum < 0
            || !Number.isFinite(stats.pa_sum) || stats.pa_sum < 0
            || !Number.isInteger(stats.wins) || stats.wins < 0 || stats.wins > stats.gp) {
            throw new Error(`Week ${week} projection inputs are invalid: usable season statistics are missing for ${team}.`);
        }
    }
}

function getMode() {
    const modeArgument = process.argv.find(argument => argument.startsWith('--mode='));
    return modeArgument ? modeArgument.slice('--mode='.length) : 'rotate';
}

async function refreshScores(runContext) {
    const viewportPath = path.join(ROOT_DIR, 'nfleTMP.htm');
    if (!fs.existsSync(viewportPath)) throw new Error('Refresh failed: nfleTMP.htm is missing. Run npm run restore:viewport.');
    const original = fs.readFileSync(viewportPath, 'utf8');
    parseWeekHeading(original, 'nfleTMP.htm');
    if (!/<article\b[^>]*class=["'][^"']*\bgame-card\b/i.test(original)) {
        throw new Error('Refresh failed: nfleTMP.htm is malformed or contains no game cards. Run npm run restore:viewport.');
    }
    const events = await fetchEvents(SEASON, 2, runContext);
    let scoreResults = scoreResultsFromEvents(filterEventsForSeason(events, SEASON).filter(isCompleted));
    let updated = annotateHtml(original, scoreResults);
    if (!isCompleteCanonical(updated)) {
        const fallbackResults = await fetchFallbackScores(updated, runContext);
        scoreResults = mergeScoreResults(scoreResults, fallbackResults);
        updated = annotateHtml(original, scoreResults);
    }
    writeAtomic(viewportPath, updated);
    console.log('NFL viewport refreshed: nfleTMP.htm only');
}

async function restoreViewport() {
    const { issuePath } = loadAndValidateRotationState(ROOT_DIR, Number(SEASON));
    copyAtomic(issuePath, path.join(ROOT_DIR, 'nfleTMP.htm'));
    console.log('NFL viewport restored from the validated canonical issue');
}

function recoverRotation() {
    const weekArgument = process.argv.find(argument => argument.startsWith('--week='));
    const week = Number(weekArgument?.slice('--week='.length));
    if (!/^\d+$/.test(weekArgument?.slice('--week='.length) || '') || week < 1 || week > 18) {
        throw new Error('Recovery requires an explicit --week=NN argument from 1 through 18.');
    }
    if (process.env.NFL_CONFIRM_ROTATION_RECOVERY !== 'yes') {
        throw new Error('Recovery requires NFL_CONFIRM_ROTATION_RECOVERY=yes.');
    }
    const issuePath = path.join(ROOT_DIR, `nfle26-${String(week).padStart(2, '0')}.htm`);
    if (!fs.existsSync(issuePath)) throw new Error(`Recovery failed: ${path.basename(issuePath)} does not exist.`);
    parseWeekHeading(fs.readFileSync(issuePath, 'utf8'), path.basename(issuePath));
    writeRotationState(ROOT_DIR, week, 'recovery');
    console.log(`Rotation state recovered for Week ${week}`);
}

function writeAtomic(filePath, content) {
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryPath, content, 'utf8');
    fs.renameSync(temporaryPath, filePath);
}

function writeViewportFromCanonical(canonicalHtml, events, rootDir = ROOT_DIR) {
    writeAtomic(path.join(rootDir, 'nfleTMP.htm'), annotateHtml(canonicalHtml, scoreResultsFromEvents(events)));
}

function annotateHtml(html, results) {
    const scoreResults = results instanceof Map ? results : scoreResultsFromEvents(results);
    return html.replace(
        /<article\b[^>]*class=["'][^"']*\bgame-card\b[^"']*["'][\s\S]*?<\/article>/gi,
        block => annotateCompletedCard(block, scoreResults)
    );
}

function scoreResultsFromEvents(events) {
    const results = new Map();
    for (const event of events) {
        const { home, away } = getTeams(event);
        const awayScore = Number(away.score);
        const homeScore = Number(home.score);
        if (!Number.isFinite(awayScore) || !Number.isFinite(homeScore)) continue;
        results.set(`${away.team.abbreviation}_${home.team.abbreviation}`.toUpperCase(), {
            source: 'espn',
            away: away.team.abbreviation.toUpperCase(),
            home: home.team.abbreviation.toUpperCase(),
            scoreString: `${away.team.abbreviation.toUpperCase()} ${awayScore} - ${home.team.abbreviation.toUpperCase()} ${homeScore}`,
            awayScore,
            homeScore
        });
    }
    return results;
}

async function fetchFallbackScores(html, runContext) {
    const missing = missingMatchups(html);
    if (!missing.length) return new Map();
    const providerResults = [];
    if (ODDS_API_KEY) providerResults.push(fetchOddsApiScores(runContext));
    if (API_SPORTS_KEY) providerResults.push(fetchApiSportsScores(runContext));
    if (HIGHLIGHTLY_API_KEY && HIGHLIGHTLY_BASE_URL) providerResults.push(fetchHighlightlyScores(runContext));
    if (!providerResults.length) return new Map();
    const responses = await Promise.allSettled(providerResults);
    const successfulResults = responses
        .filter(response => response.status === 'fulfilled')
        .flatMap(response => response.value);
    return mergeProviderResults(successfulResults, missing);
}

function missingMatchups(html) {
    const missing = [];
    const cards = html.match(/<article\b[^>]*class=["'][^"']*\bgame-card\b[^"']*["'][\s\S]*?<\/article>/gi) || [];
    for (const card of cards) {
        if (!/FINAL-SCORE-[A-Z0-9]+-[A-Z0-9]+/i.test(card)) continue;
        const matchup = /data-game=["']([A-Z0-9]+)-([A-Z0-9]+)["']/i.exec(card);
        if (matchup) missing.push(`${matchup[1].toUpperCase()}_${matchup[2].toUpperCase()}`);
    }
    return missing;
}

function mergeScoreResults(primary, fallback) {
    const merged = new Map(primary);
    for (const [key, result] of fallback) {
        const existing = merged.get(key);
        if (existing && (existing.awayScore !== result.awayScore || existing.homeScore !== result.homeScore)) {
            throw new Error(`Score provider disagreement for ${key}: ${existing.source} reported ${existing.scoreString}; ${result.source} reported ${result.scoreString}.`);
        }
        if (!existing) merged.set(key, result);
    }
    return merged;
}

function mergeProviderResults(providerResults, missingKeys) {
    const merged = new Map();
    for (const result of providerResults) {
        const key = `${result.away}_${result.home}`;
        if (!missingKeys.includes(key)) continue;
        const existing = merged.get(key);
        if (existing && (existing.awayScore !== result.awayScore || existing.homeScore !== result.homeScore)) {
            throw new Error(`Fallback score disagreement for ${key}: ${existing.source} reported ${existing.scoreString}; ${result.source} reported ${result.scoreString}.`);
        }
        merged.set(key, result);
    }
    return merged;
}

async function fetchApiSportsScores(runContext) {
    const url = new URL(`${API_SPORTS_BASE_URL.replace(/\/$/, '')}/games`);
    url.searchParams.set('league', '1');
    url.searchParams.set('season', SEASON);
    try {
        const payload = await requestJson(url, { headers: { 'x-apisports-key': API_SPORTS_KEY } }, 'API-Sports scores', runContext);
        return (payload?.response || []).map(normalizeApiSportsGame).filter(Boolean);
    } catch (error) {
        console.error(`API-Sports scores unavailable: ${error.message}`);
        return [];
    }
}

async function fetchOddsApiScores(runContext) {
    const url = new URL(`${ODDS_BASE_URL.replace(/\/$/, '')}/sports/americanfootball_nfl/scores`);
    url.searchParams.set('daysFrom', '3');
    url.searchParams.set('apiKey', ODDS_API_KEY);
    try {
        const payload = await requestJson(url, { headers: { 'User-Agent': 'TheNFLEdge/2026 (+https://thenfledge.com)' } }, 'Odds API scores', runContext);
        return (Array.isArray(payload) ? payload : []).map(normalizeOddsApiScore).filter(Boolean);
    } catch (error) {
        console.error(`Odds API scores unavailable: ${error.message}`);
        return [];
    }
}

async function fetchHighlightlyScores(runContext) {
    const dates = Array.from({ length: 4 }, (_, index) => {
        const date = new Date();
        date.setUTCDate(date.getUTCDate() - index);
        return date.toISOString().slice(0, 10);
    });
    const responses = await Promise.all(dates.map(async date => {
        const url = new URL(`${HIGHLIGHTLY_BASE_URL.replace(/\/$/, '')}/matches`);
        url.searchParams.set('date', date);
        try {
            return await requestJson(url, { headers: { 'x-rapidapi-key': HIGHLIGHTLY_API_KEY, 'x-rapidapi-host': HIGHLIGHTLY_HOST } }, `Highlightly scores for ${date}`, runContext);
        } catch (error) {
            console.error(`Highlightly scores for ${date} unavailable: ${error.message}`);
            return null;
        }
    }));
    return responses.filter(Boolean).flatMap(payload => (payload.data || payload.matches || payload.response || []).map(normalizeHighlightlyMatch).filter(Boolean));
}

function normalizeApiSportsGame(game) {
    const away = game.game?.teams?.away?.name || game.teams?.away?.name;
    const home = game.game?.teams?.home?.name || game.teams?.home?.name;
    const awayScore = Number(game.game?.scores?.away?.total ?? game.scores?.away?.total);
    const homeScore = Number(game.game?.scores?.home?.total ?? game.scores?.home?.total);
    const status = game.game?.status?.short || game.status?.short || game.game?.status?.long || game.status?.long;
    return normalizeProviderScore(away, home, awayScore, homeScore, 'api-sports', isFinalProviderStatus(status));
}

function normalizeOddsApiScore(game) {
    if (game.completed !== true) return null;
    const scores = Array.isArray(game.scores) ? game.scores : [];
    const awayScore = scores.find(score => score.name === game.away_team)?.score;
    const homeScore = scores.find(score => score.name === game.home_team)?.score;
    return normalizeProviderScore(game.away_team, game.home_team, Number(awayScore), Number(homeScore), 'odds-api', true);
}

function normalizeHighlightlyMatch(match) {
    const away = match.awayTeam?.name || match.away?.name || match.teams?.away?.name || match.awayTeam;
    const home = match.homeTeam?.name || match.home?.name || match.teams?.home?.name || match.homeTeam;
    const awayScore = Number(match.awayTeam?.score ?? match.away?.score ?? match.scores?.away);
    const homeScore = Number(match.homeTeam?.score ?? match.home?.score ?? match.scores?.home);
    const status = match.status?.short || match.status?.type || match.status;
    const completed = match.completed === true || match.isFinished === true || isFinalProviderStatus(status);
    return normalizeProviderScore(away, home, awayScore, homeScore, 'highlightly', completed);
}

function isFinalProviderStatus(status) {
    return /^(AOT|COMPLETED|FINAL|FINISHED|FT|POST|FINAL\/OT)$/i.test(String(status || '').trim());
}

const TEAM_ALIASES = {
    'NEW ENGLAND PATRIOTS': 'NE', 'SEATTLE SEAHAWKS': 'SEA', 'SAN FRANCISCO 49ERS': 'SF',
    'LOS ANGELES RAMS': 'LAR', 'TAMPA BAY BUCCANEERS': 'TB', 'CINCINNATI BENGALS': 'CIN',
    'NEW ORLEANS SAINTS': 'NO', 'DETROIT LIONS': 'DET', 'NEW YORK JETS': 'NYJ', 'TENNESSEE TITANS': 'TEN',
    'BALTIMORE RAVENS': 'BAL', 'INDIANAPOLIS COLTS': 'IND', 'ATLANTA FALCONS': 'ATL', 'PITTSBURGH STEELERS': 'PIT',
    'CHICAGO BEARS': 'CHI', 'CAROLINA PANTHERS': 'CAR', 'CLEVELAND BROWNS': 'CLE', 'JACKSONVILLE JAGUARS': 'JAX',
    'BUFFALO BILLS': 'BUF', 'HOUSTON TEXANS': 'HOU', 'MIAMI DOLPHINS': 'MIA', 'LAS VEGAS RAIDERS': 'LV',
    'GREEN BAY PACKERS': 'GB', 'MINNESOTA VIKINGS': 'MIN', 'WASHINGTON COMMANDERS': 'WSH', 'PHILADELPHIA EAGLES': 'PHI',
    'ARIZONA CARDINALS': 'ARI', 'LOS ANGELES CHARGERS': 'LAC', 'DALLAS COWBOYS': 'DAL', 'NEW YORK GIANTS': 'NYG',
    'DENVER BRONCOS': 'DEN', 'KANSAS CITY CHIEFS': 'KC'
};

function normalizeTeam(value) {
    const text = String(value || '').trim().toUpperCase();
    return TEAM_ALIASES[text] || text;
}

function normalizeProviderScore(away, home, awayScore, homeScore, source, completed = true) {
    const awayAbbreviation = normalizeTeam(away);
    const homeAbbreviation = normalizeTeam(home);
    if (!completed || !/^[A-Z0-9]{2,4}$/.test(awayAbbreviation) || !/^[A-Z0-9]{2,4}$/.test(homeAbbreviation) || !Number.isFinite(awayScore) || !Number.isFinite(homeScore)) return null;
    return { source, away: awayAbbreviation, home: homeAbbreviation, awayScore, homeScore, scoreString: `${awayAbbreviation} ${awayScore} - ${homeAbbreviation} ${homeScore}` };
}

function isCompleteCanonical(html) {
    const cards = html.match(/<article\b[^>]*class=["'][^"']*\bgame-card\b[^"']*["'][\s\S]*?<\/article>/gi) || [];
    // require an actual parseable score in the Final Score cell, not just the absence of the placeholder text
    return cards.length > 0 && cards.every(card => {
        if (/FINAL-SCORE-[A-Z0-9]+-[A-Z0-9]+/i.test(card)) return false;
        const finalScoreCell = /<td><b>Final Score:<\/b><\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/i.exec(card);
        return !!finalScoreCell && /[A-Z0-9]{2,4}\s+-?\d+\s*-\s*[A-Z0-9]{2,4}\s+-?\d+/i.test(finalScoreCell[1]);
    });
}

async function fetchEvents(season, seasonType, runContext, week) {
    const url = new URL(ESPN_BASE_URL);
    url.searchParams.set('dates', season);
    url.searchParams.set('seasontype', seasonType);
    if (week !== undefined) url.searchParams.set('week', String(week));
    url.searchParams.set('limit', '1000');
    if (ESPN_API_KEY) url.searchParams.set('apikey', ESPN_API_KEY);
    try {
        const payload = await requestJson(url, {
            headers: { 'User-Agent': 'TheNFLEdge/2026 (+https://thenfledge.com)' }
        }, `ESPN schedule season ${season}, type ${seasonType}`, runContext);
        if (!Array.isArray(payload?.events)) throw new Error('response did not contain an events array');
        return payload.events;
    } catch (error) {
        console.error(`ESPN schedule unavailable for season ${season}, type ${seasonType}: ${error.message}`);
        if (!API_SPORTS_KEY) throw error;
        const fallback = await fetchApiSportsSchedule(season, runContext);
        if (!fallback.length) throw error;
        console.warn(`Using ${fallback.length} API-Sports schedule events after ESPN failure.`);
        return fallback;
    }
}

async function fetchApiSportsSchedule(season, runContext) {
    const url = new URL(`${API_SPORTS_BASE_URL.replace(/\/$/, '')}/games`);
    url.searchParams.set('league', '1');
    url.searchParams.set('season', String(season));
    try {
        const payload = await requestJson(url, { headers: { 'x-apisports-key': API_SPORTS_KEY } }, `API-Sports schedule season ${season}`, runContext);
        return (payload?.response || []).map(game => normalizeApiSportsEvent(game, season)).filter(Boolean);
    } catch (error) {
        console.error(`API-Sports schedule unavailable for season ${season}: ${error.message}`);
        return [];
    }
}

function normalizeApiSportsEvent(game, season = Number(SEASON)) {
    if (!game || typeof game !== 'object') return null;
    const record = game.game || game;
    const awayTeam = record.teams?.away;
    const homeTeam = record.teams?.home;
    const stageLabel = `${record.stage || ''} ${record.week || ''}`.trim();
    const week = Number(stageLabel.match(/\d+/)?.[0]);
    const date = record.date?.date || record.date || record.game?.date;
    if (!awayTeam?.name || !homeTeam?.name || !Number.isInteger(week) || !date) return null;
    const eventDate = new Date(date);
    if (Number.isNaN(eventDate.valueOf())) return null;
    const status = record.status?.short || record.status?.long || '';
    const completed = isFinalProviderStatus(status);
    const abbreviation = name => normalizeTeam(name);
    return {
        id: String(record.id || record.game?.id || `${week}-${date}-${awayTeam.name}-${homeTeam.name}`),
        date: eventDate.toISOString(),
        week: { number: week },
        season: { year: Number(record.season?.year || season), ...(/regular season/i.test(stageLabel) ? { type: 2 } : {}) },
        source: 'api-sports-schedule',
        status: { type: { completed, state: completed ? 'post' : 'pre' } },
        competitions: [{
            odds: [],
            competitors: [
                { homeAway: 'away', team: { name: awayTeam.name, abbreviation: abbreviation(awayTeam.name) }, score: record.scores?.away?.total },
                { homeAway: 'home', team: { name: homeTeam.name, abbreviation: abbreviation(homeTeam.name) }, score: record.scores?.home?.total }
            ]
        }]
    };
}

async function requestJson(url, options, label, runContext) {
    let lastError;
    const attempts = Math.max(1, API_RETRIES + 1);
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            const response = await fetch(url, { ...options, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
            if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
            const payload = await response.json();
            runContext?.recordSuccess();
            return payload;
        } catch (error) {
            lastError = error;
            console.error(`${label} request attempt ${attempt}/${attempts} failed: ${error.message}`);
        }
    }
    throw lastError;
}

function buildWeekOneHistory(previousSeasonEvents, preseasonEvents, season = Number(SEASON)) {
    const completedPrevious = previousSeasonEvents
        .filter(isCompleted)
        .sort((a, b) => new Date(b.date) - new Date(a.date));
    const completedPreseason = preseasonEvents
        .filter(isCompleted)
        .sort((a, b) => new Date(a.date) - new Date(b.date));
    const histories = {};

    for (const event of completedPreseason) addEventToHistory(histories, event, 3, season);
    for (const event of completedPrevious) addEventToHistory(histories, event, 2, season);

    return Object.fromEntries(Object.entries(histories).map(([team, games]) => {
        const selected = games.slice(-5);
        return [team, {
            pf_sum: selected.reduce((sum, game) => sum + game.pf, 0),
            pa_sum: selected.reduce((sum, game) => sum + game.pa, 0),
            pfpq: selected.reduce((sum, game) => sum + game.pf / 20, 0),
            papq: selected.reduce((sum, game) => sum + game.pa / 20, 0),
            pfpq_avg: selected.reduce((sum, game) => sum + game.pf / 20, 0) / selected.length,
            papq_avg: selected.reduce((sum, game) => sum + game.pa / 20, 0) / selected.length,
            wins: selected.reduce((sum, game) => sum + game.win, 0),
            gp: selected.length,
            sources: selected.map(game => game.source)
        }];
    }));
}

function isCompleted(event) {
    return event.status?.type?.completed === true;
}

function addEventToHistory(histories, event, limitPerTeam = 3, season = Number(SEASON)) {
    const { home, away } = getTeams(event);
    const homeScore = Number(home.score);
    const awayScore = Number(away.score);
    if (!Number.isFinite(homeScore) || !Number.isFinite(awayScore)) return;
    const source = Number(event.season?.year || 0) === season ? 'current-preseason' : 'previous-regular-season';
    addHistoricalGame(histories, home.team.abbreviation, homeScore, awayScore, source, limitPerTeam);
    addHistoricalGame(histories, away.team.abbreviation, awayScore, homeScore, source, limitPerTeam);
}

function addHistoricalGame(histories, teamName, pointsFor, pointsAgainst, source, limitPerTeam) {
    const team = teamName.toUpperCase();
    if (!histories[team]) histories[team] = [];
    const priorGames = histories[team].filter(game => game.source === source);
    if (priorGames.length >= limitPerTeam) return;
    histories[team].push({
        pf: pointsFor,
        pa: pointsAgainst,
        win: pointsFor > pointsAgainst ? 1 : 0,
        source
    });
}

async function mergeOdds(matchups, runContext) {
    if (!ODDS_API_KEY) return matchups;
    const url = new URL(`${ODDS_BASE_URL.replace(/\/$/, '')}/sports/americanfootball_nfl/odds/`);
    url.searchParams.set('regions', 'us');
    url.searchParams.set('markets', 'spreads,totals');
    url.searchParams.set('oddsFormat', 'american');
    url.searchParams.set('apiKey', ODDS_API_KEY);
    try {
        const oddsEvents = await requestJson(url, { headers: { 'User-Agent': 'TheNFLEdge/2026 (+https://thenfledge.com)' } }, 'Odds API odds', runContext);
        return matchups.map(matchup => {
            const oddsEvent = oddsEvents.find(event => sameMatchup(event, matchup));
            return oddsEvent ? applyOdds(matchup, oddsEvent) : matchup;
        });
    } catch (error) {
        console.error(`Odds enrichment skipped: ${error.message}`);
        return matchups;
    }
}

function sameMatchup(oddsEvent, matchup) {
    const names = `${oddsEvent.away_team} ${oddsEvent.home_team}`.toUpperCase();
    return names.includes(matchup.away) && names.includes(matchup.home);
}

function applyOdds(matchup, oddsEvent) {
    const bookmaker = oddsEvent.bookmakers?.[0];
    const markets = Object.fromEntries((bookmaker?.markets || []).map(market => [market.key, market.outcomes]));
    const spread = markets.spreads?.find(outcome => outcome.name.toUpperCase().includes(matchup.home));
    const total = markets.totals?.find(outcome => outcome.point != null);
    return {
        ...matchup,
        line: spread?.point != null ? `${matchup.home} ${spread.point > 0 ? '+' : ''}${spread.point}` : matchup.line,
        ou: total?.point ?? matchup.ou,
        odds_source: 'odds-api'
    };
}

function getTeams(event) {
    const competition = event.competitions?.[0];
    const home = competition?.competitors?.find(team => team.homeAway === 'home');
    const away = competition?.competitors?.find(team => team.homeAway === 'away');
    if (!home || !away) throw new Error(`Event ${event.id || 'unknown'} is missing home or away team`);
    return { competition, home, away };
}

function toMatchup(event) {
    const { competition, home, away } = getTeams(event);
    const odds = competition.odds?.[0];
    return {
        event_id: event.id,
        date: event.date,
        away: away.team.abbreviation.toUpperCase(),
        home: home.team.abbreviation.toUpperCase(),
        line: odds?.details || 'TBD',
        ou: odds?.overUnder ?? null
    };
}

function calculateRollingStats(events) {
    const histories = {};
    for (const event of events) {
        const { home, away } = getTeams(event);
        const homeScore = Number(home.score);
        const awayScore = Number(away.score);
        if (!Number.isFinite(homeScore) || !Number.isFinite(awayScore)) continue;
        addGame(histories, home.team.abbreviation, homeScore, awayScore);
        addGame(histories, away.team.abbreviation, awayScore, homeScore);
    }

    return Object.fromEntries(Object.entries(histories).map(([team, games]) => {
        const lastFour = games.slice(-4);
        return [team.toUpperCase(), {
            pf_sum: lastFour.reduce((sum, game) => sum + game.pf, 0),
            pa_sum: lastFour.reduce((sum, game) => sum + game.pa, 0),
            wins: lastFour.reduce((sum, game) => sum + game.win, 0),
            gp: lastFour.length
        }];
    }));
}

function addGame(histories, teamName, pointsFor, pointsAgainst) {
    const team = teamName.toUpperCase();
    if (!histories[team]) histories[team] = [];
    histories[team].push({ pf: pointsFor, pa: pointsAgainst, win: pointsFor > pointsAgainst ? 1 : 0 });
}

function annotateCompletedCard(block, results) {
    const matchupMatch = /data-game=["']([A-Z0-9]+)-([A-Z0-9]+)["']/i.exec(block);
    if (!matchupMatch) return block;

    const away = matchupMatch[1].toUpperCase();
    const home = matchupMatch[2].toUpperCase();
    const gameData = results.get(`${away}_${home}`.toUpperCase());
    if (!gameData) return block;

    const projectedMatch = /Projected Score:<\/b><\/td>\s*<td[^>]*>\s*[A-Z0-9]+\s+(-?\d+)\s*-\s*[A-Z0-9]+\s+(-?\d+)\s*<\/td>/i.exec(block);
    const lineMatch = /Line:\s*([A-Z0-9]+)\s+([+-]\d+(?:\.\d+)?)\s+O\/U\s+(\d+(?:\.\d+)?)/i.exec(block);
    if (!projectedMatch || !lineMatch) return replaceFinalScore(block, gameData.scoreString);

    const projectedAway = Number(projectedMatch[1]);
    const projectedHome = Number(projectedMatch[2]);
    const spreadTeam = lineMatch[1].toUpperCase();
    const spread = Number(lineMatch[2]);
    const overUnder = Number(lineMatch[3]);
    const actualAway = gameData.awayScore;
    const actualHome = gameData.homeScore;

    const projectedMargin = projectedAway - projectedHome;
    const actualMargin = actualAway - actualHome;
    const winnerCorrect = projectedMargin !== 0 && actualMargin !== 0 && Math.sign(projectedMargin) === Math.sign(actualMargin);
    const projectedSpreadMargin = spreadTeam === away ? projectedAway - projectedHome : projectedHome - projectedAway;
    const actualSpreadMargin = spreadTeam === away ? actualAway - actualHome : actualHome - actualAway;
    const projectedCover = projectedSpreadMargin + spread;
    const actualCover = actualSpreadMargin + spread;
    const atsCorrect = projectedCover !== 0
        && (actualCover === 0 || Math.sign(projectedCover) === Math.sign(actualCover));
    const projectedTotal = projectedAway + projectedHome;
    const actualTotal = actualAway + actualHome;
    const totalMarker = projectedTotal > overUnder && actualTotal > overUnder
        ? '&nbsp;(O)'
        : projectedTotal < overUnder && actualTotal < overUnder
            ? '&nbsp;(U)'
            : '';

    const markers = `${winnerCorrect ? ' W' : ''}${totalMarker}`;
    const scoreMarkup = atsCorrect
        ? `<span class="final-score final-score-cover" style="color: green; font-weight: 700">${gameData.scoreString}${markers}</span>`
        : `<span class="final-score">${gameData.scoreString}${markers}</span>`;
    return replaceFinalScore(block, scoreMarkup);
}

function replaceFinalScore(block, replacement) {
    return block.replace(
        /(<tr>\s*<td><b>Final Score:<\/b><\/td>\s*<td[^>]*>)[\s\S]*?(<\/td>\s*<\/tr>)/i,
        `$1${replacement}$2`
    );
}

if (require.main === module) {
    main().catch(error => {
        console.error(`NFL fetch failed: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = {
    annotateCompletedCard,
    enforceSequentialTarget,
    loadAndValidateRotationState,
    mergeProviderResults,
    normalizeApiSportsGame,
    normalizeApiSportsEvent,
    normalizeHighlightlyMatch,
    normalizeOddsApiScore,
    normalizeProviderScore,
    parseTargetOverride,
    parseRecoveryArguments,
    recoverProjections,
    fetchEvents,
    requestJson,
    resolveTargetWeek,
    scheduleWindows,
    rotate,
    validateProjectionInputs,
    validateScheduleEventCollection,
    weekScheduleEvents
};