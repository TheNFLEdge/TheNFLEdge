import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from urllib.parse import urljoin
from unittest.mock import patch

from bs4 import BeautifulSoup


MODULE_PATH = Path(__file__).parents[1] / "nfl-projection.py"
SPEC = importlib.util.spec_from_file_location("nfl_projection", MODULE_PATH)
PROJECTION = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROJECTION)


class NflProjectionTests(unittest.TestCase):
    def setUp(self):
        self.multiplier_patch = patch.dict(PROJECTION.P_MULTIPLIERS, {
            "1.0": 2.4, "0.75": 2.2, "0.5": 2.0, "0.25": 1.66, "0.0": 1.5,
        })
        self.margin_patch = patch.object(PROJECTION, "MARGIN_ADJUSTMENT", 2.0)
        self.multiplier_patch.start()
        self.margin_patch.start()
        self.addCleanup(self.multiplier_patch.stop)
        self.addCleanup(self.margin_patch.stop)

    @staticmethod
    def valid_projection_data(week=17):
        teams = sorted(PROJECTION.NFL_TEAMS)
        matchups = [
            {
                "event_id": f"{week}-{index // 2 + 1}",
                "date": f"2026-12-{index // 2 + 1:02d}T17:00:00Z",
                "away": teams[index],
                "home": teams[index + 1],
                "line": f"{teams[index]} -1",
                "ou": 44.5,
            }
            for index in range(0, len(teams), 2)
        ]
        team_stats = {
            team: {"pf_sum": 80, "pa_sum": 64, "wins": 2, "gp": 4}
            for team in teams
        }
        return {"season": 2026, "target_week": week, "matchups": matchups, "team_stats": team_stats}

    @staticmethod
    def write_active_state(root, week=17):
        issue_path = root / f"nfle26-{week:02d}.htm"
        issue_path.write_text(f"<h1>Week {week} Picks</h1><article>partial source</article>\n", encoding="utf-8")
        state = {
            "schema_version": 1,
            "season": 2026,
            "active_week": week,
            "active_issue": issue_path.name,
            "active_issue_sha256": PROJECTION.canonical_sha256(issue_path),
            "generated_at": "2026-12-28T00:00:00Z",
            "generated_by": "rotation",
            "viewport": "nfleTMP.htm",
        }
        state_path = root / "nfl_rotation_state.json"
        state_path.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
        return issue_path, state_path

    def test_projection_adds_ppqf_and_ppqa_before_multiplier(self):
        stats = {
            "NE": {"pf_sum": 80, "pa_sum": 60, "wins": 4, "gp": 4},
            "SEA": {"pf_sum": 72, "pa_sum": 64, "wins": 2, "gp": 4},
        }

        # (80/16 + 64/16) = 9.0; 9.0 * 2.4 = 21.6; ceil(21.6 + 2) = 24
        self.assertEqual(PROJECTION.project_score("NE", "SEA", stats), 24)

    def test_projection_never_goes_below_zero(self):
        stats = {
            "NE": {"pf_sum": 0, "pa_sum": 0, "wins": 0, "gp": 4},
            "SEA": {"pf_sum": 0, "pa_sum": 0, "wins": 0, "gp": 4},
        }

        self.assertEqual(PROJECTION.project_score("NE", "SEA", stats), 0)

    def test_tie_goes_to_higher_unrounded_projection(self):
        stats = {
            "NE": {"pf_sum": 33, "pa_sum": 32, "wins": 2, "gp": 4},
            "SEA": {"pf_sum": 32, "pa_sum": 32, "wins": 2, "gp": 4},
        }

        away, home = PROJECTION.project_matchup("NE", "SEA", stats)
        self.assertEqual((away, home), (9, 8))
        self.assertGreater(away, home)

    def test_exact_tie_goes_to_home_team(self):
        stats = {
            "NE": {"pf_sum": 32, "pa_sum": 32, "wins": 2, "gp": 4},
            "SEA": {"pf_sum": 32, "pa_sum": 32, "wins": 2, "gp": 4},
        }
        self.assertEqual(PROJECTION.project_matchup("NE", "SEA", stats), (8, 9))

    def test_impossible_scores_are_adjusted(self):
        fix = PROJECTION.fix_impossible_score
        self.assertEqual([fix(s) for s in (0, 1, 2, 3, 4, 5, 6, 7)], [0, 3, 3, 3, 6, 6, 6, 7])

    def test_matchup_never_ties_or_gives_impossible_scores(self):
        for pf in range(0, 40, 3):
            for pa in range(0, 40, 3):
                stats = {
                    "A": {"pf_sum": pf, "pa_sum": pa, "wins": 2, "gp": 4},
                    "B": {"pf_sum": pa, "pa_sum": pf, "wins": 2, "gp": 4},
                }
                with self.subTest(pf=pf, pa=pa):
                    scores = PROJECTION.project_matchup("A", "B", stats)
                    self.assertNotEqual(*scores)
                    self.assertTrue(all(score not in (1, 2, 4, 5) for score in scores))

    def test_feesh_banner_resolves_in_root_and_archived_issues(self):
        site = "https://thenfledge.github.io/TheNFLEdge/"
        pages = (
            (PROJECTION.render_feeshvertisement(), "images/gfeesh-promo-ad.jpg"),
            ((PROJECTION.ROOT / "archives" / "2026" / "nfle26-09F.htm").read_text(encoding="utf-8"),
             "images/gfish-promo-ad.jpg"),
            ((PROJECTION.ROOT / "archives" / "2026" / "nfle26-10F.htm").read_text(encoding="utf-8"),
             "images/gfish-promo-ad.jpg"),
        )
        for html, asset in pages:
            expected = urljoin(site, asset)
            image = BeautifulSoup(html, "html.parser").find("img", alt="Greggy Feesh Promo Banner")
            self.assertIsNotNone(image)
            for page in ("nfleTMP.htm", "archives/2026/nfle26-10F.htm"):
                with self.subTest(page=page):
                    self.assertEqual(urljoin(urljoin(site, page), image["src"]), expected)

    def test_weekly_ad_placement_and_thanksgiving_selection(self):
        matchups = [{"away": f"A{i}", "home": f"B{i}", "line": "A -1"} for i in range(16)]
        site = "https://thenfledge.github.io/TheNFLEdge/"
        for week in (10, 11, 12, 13):
            with self.subTest(week=week):
                html = PROJECTION.render_week(matchups, {}, week)
                soup = BeautifulSoup(html, "html.parser")
                sections = soup.select("section.ad-box")
                self.assertEqual(len(sections), 4)
                nba, chw, liberty, feesh = sections
                self.assertEqual(nba["data-ad-asset"], "nba-edge")
                self.assertEqual(nba.find("a")["href"], PROJECTION.NBA_EDGE_URL)
                self.assertEqual(nba.find("img")["src"], PROJECTION.NBA_EDGE_BASKETBALL_URL)
                self.assertIn("PRO Properties Group", chw.get_text())
                self.assertIn("Liberty Mutual", liberty.get_text())
                self.assertLess(html.index('data-game="A3-B3"'), html.index("<!--NBAEDGEADVERTISEMENT-->"))
                self.assertLess(html.index("<!--NBAEDGEADVERTISEMENT-->"), html.index('data-game="A4-B4"'))
                self.assertEqual(html.count("<!--ADVERTISEMENT-->"), 1)
                self.assertEqual(html.count("<!--FEESHVERTISEMENT-->"), 1)
                image = feesh.find("img")
                if week in (11, 12):
                    self.assertEqual(image["src"], urljoin(site, "images/gfeesh-thanksgiving-ad.jpg"))
                    self.assertIn(PROJECTION.PUMPKIN_PIE_RELEASE_URL, html)
                    self.assertIn(PROJECTION.THANKSGIVING_RELEASE_URL, html)
                else:
                    self.assertEqual(image["src"], urljoin(site, "images/gfeesh-promo-ad.jpg"))
                    self.assertIn("Catch the latest", feesh.get_text())
                    self.assertIn("FRESH FEESH", feesh.get_text())
                    self.assertIn("color:#7fff00;", feesh.find("strong")["style"])
                    self.assertIn("color:#c15cff;", feesh.find_all("strong")[-1]["style"])
                    self.assertNotIn(PROJECTION.THANKSGIVING_RELEASE_URL, html)
                for page in ("nfleTMP.htm", "archives/2026/nfle26-10F.htm"):
                    self.assertEqual(urljoin(urljoin(site, page), nba.find("img")["src"]),
                                     PROJECTION.NBA_EDGE_BASKETBALL_URL)
                    self.assertEqual(urljoin(urljoin(site, page), image["src"]), image["src"])
        for asset in ("nbaedge-banner.jpg", "gfeesh-thanksgiving-ad.jpg", "gfeesh-promo-ad.jpg"):
            self.assertTrue((PROJECTION.ROOT / "images" / asset).is_file())

    def test_weekly_cards_group_by_eastern_date_and_emphasize_projected_scores(self):
        data = self.valid_projection_data()
        matchups = data["matchups"]
        matchups[0]["date"] = "2027-01-01T01:15:00Z"
        matchups[1]["date"] = "2027-01-03T00:30:00Z"
        matchups[2]["date"] = "2027-01-03T01:00:00Z"
        for matchup in matchups[3:15]:
            matchup["date"] = "2027-01-03T17:00:00Z"
        matchups[15]["date"] = "2027-01-04T17:00:00Z"

        html = PROJECTION.render_week(matchups, data["team_stats"], 17)
        soup = BeautifulSoup(html, "html.parser")
        groups = soup.select("section.game-day-group")

        self.assertEqual(
            [heading.get_text() for heading in soup.select("h2.game-day")],
            ["Thursday Dec 31, 2026", "Saturday Jan 2, 2027", "Sunday Jan 3, 2027", "Monday Jan 4, 2027"],
        )
        self.assertEqual([len(group.select(".game-card")) for group in groups], [1, 2, 12, 1])
        self.assertTrue(all(group.select_one("h2.game-day") for group in groups))
        self.assertTrue(all(":" not in heading.get_text() for heading in soup.select("h2.game-day")))
        self.assertLess(html.index('class="game-day"'), html.index('data-game="'))
        self.assertTrue(all(not card.h2.get_text().startswith("Game ") for card in soup.select(".game-card")))
        projected_score = soup.select_one("tr.projected-score")
        self.assertIsNotNone(projected_score.select_one("td strong"))
        template = PROJECTION.TEMPLATE_FILE.read_text(encoding="utf-8")
        self.assertIn(".projected-score td { color: #101820; font-family: Arial, sans-serif;", template)
        self.assertIn('class="game-day-group" data-game-day=', html)

    def test_banner_ads_have_readable_overlay_and_caption_structure(self):
        nba = BeautifulSoup(PROJECTION.render_nbaedge_advertisement(), "html.parser")
        nba_link = nba.find("a")
        self.assertIn("nba-edge-ad__ball", nba_link.find("img")["class"])
        self.assertIn("Get the edge every day.", nba_link.get_text())
        self.assertIn("Get The NBA Edge", nba_link.get_text())
        self.assertNotIn("Explore The NBA Edge", nba_link.get_text())

        feesh = BeautifulSoup(PROJECTION.render_thanksgiving_feeshvertisement(), "html.parser")
        image = feesh.find("img")
        artwork = image.parent
        self.assertIn("object-fit:cover", image["style"])
        self.assertEqual(
            {link["href"] for link in artwork.find_all("a")},
            {PROJECTION.PUMPKIN_PIE_RELEASE_URL, PROJECTION.THANKSGIVING_RELEASE_URL},
        )
        self.assertIn("position:absolute", artwork.find("a").parent["style"])
        self.assertIn("What's better than Thanksgiving", artwork.find_next_sibling("div").get_text())

        regular_feesh = BeautifulSoup(PROJECTION.render_feeshvertisement(), "html.parser")
        regular_image = regular_feesh.find("img")
        overlay = regular_image.find_next("div")
        self.assertIn("background:rgba(0,0,0,0.78)", overlay["style"])
        self.assertIn("left:0", overlay["style"])
        self.assertIn("right:0", overlay["style"])
        self.assertIn("Catch the latest", overlay.get_text(" ", strip=True))

    def test_homepage_places_nba_edge_banner_between_resources_and_approach(self):
        html = (PROJECTION.ROOT / "index.html").read_text(encoding="utf-8")
        soup = BeautifulSoup(html, "html.parser")
        resources = soup.find(id="resources-heading").find_parent("section")
        promo = soup.select_one("section.nba-edge-promo")
        approach = soup.find(id="approach-heading").find_parent("section")

        self.assertIs(resources.find_next_sibling("section"), promo)
        self.assertIs(promo.find_next_sibling("section"), approach)
        self.assertEqual(promo.find("a")["href"], PROJECTION.NBA_EDGE_URL)
        self.assertEqual(promo.find("img")["src"], PROJECTION.NBA_EDGE_BASKETBALL_URL)
        self.assertIn("nba-edge-bounce", html)

    def test_archive_vault_includes_nba_edge_banner_after_archive_table(self):
        html = (PROJECTION.ROOT / "archives" / "index.html").read_text(encoding="utf-8")
        soup = BeautifulSoup(html, "html.parser")
        note = soup.select_one(".note")
        promo = soup.select_one("section.nba-edge-promo")

        self.assertIs(note.find_next_sibling("section"), promo)
        self.assertEqual(promo.find("a")["href"], PROJECTION.NBA_EDGE_URL)
        self.assertEqual(promo.find("img")["src"], PROJECTION.NBA_EDGE_BASKETBALL_URL)

    def test_site_pages_share_navigation_and_archive_rows_link_to_seasons(self):
        root = PROJECTION.ROOT
        archive = BeautifulSoup((root / "archives" / "index.html").read_text(encoding="utf-8"), "html.parser")
        about = BeautifulSoup((root / "about-greggy.htm").read_text(encoding="utf-8"), "html.parser")
        disclaimer = BeautifulSoup((root / "disclaimer.html").read_text(encoding="utf-8"), "html.parser")
        homepage = BeautifulSoup((root / "index.html").read_text(encoding="utf-8"), "html.parser")

        tables = archive.select(".archive-section table")
        self.assertEqual([section.h2.get_text() for section in archive.select(".archive-section")],
                         ["Current Iteration", "Historical Archives"])
        self.assertEqual(len(tables), 2)
        for table in tables:
            self.assertEqual([heading.get_text() for heading in table.select("thead th")],
                             ["Season", "Record", "ATS"])
            self.assertTrue(all(row.select_one("td .row-link") for row in table.select("tbody tr")))
        self.assertEqual(archive.select_one('a[href="../about-greggy.htm#season-2025-results"]').get_text(), "2025")
        self.assertNotIn("not available", archive.get_text().lower())
        self.assertIn(".row-link::after", archive.style.get_text())

        for page in (archive, about, disclaimer):
            self.assertIsNotNone(page.select_one("header.site-bar nav.site-nav"))
            self.assertEqual(len(page.select("header.site-bar nav.site-nav a")), 4)
        self.assertIsNone(archive.select_one("header .site-banner"))
        self.assertIsNone(about.select_one("header .site-banner"))
        self.assertIsNone(disclaimer.select_one("header .site-banner"))
        self.assertEqual(about.select_one(".site-banner-link")["href"], "index.html")
        self.assertEqual(about.select_one(".site-banner-link img")["src"], "images/NFLBAN26.jpg")
        self.assertEqual(about.select_one(".site-brand-sub a")["href"], "https://panageotech.com")
        self.assertEqual(homepage.select_one(".brand-sub a")["href"], "https://panageotech.com")
        self.assertIn("Check Out the Archives", about.get_text())
        self.assertNotIn("Explore The NBA Edge", homepage.get_text())
        self.assertNotIn("Explore The NBA Edge", archive.get_text())

    def test_weekly_template_generates_navigable_viewport_and_canonical_issue(self):
        data = self.valid_projection_data(week=3)
        stats = data["team_stats"]
        matchups = data["matchups"]
        template = PROJECTION.TEMPLATE_FILE.read_text(encoding="utf-8")
        self.assertIn("<!-- GAME-CARDS -->\n            <!--ADVERTISEMENT-->", template)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            handoff = root / "handoff.json"
            handoff.write_text(json.dumps(data), encoding="utf-8")
            with patch.object(PROJECTION, "ROOT", root), \
                 patch.object(PROJECTION, "HANDOFF_FILE", handoff), \
                 patch.object(PROJECTION, "load_generation_state") as validate, \
                 patch.object(PROJECTION, "write_manifest") as manifest:
                PROJECTION.main([])

            canonical = root / "nfle26-03.htm"
            html = canonical.read_text(encoding="utf-8")
            self.assertEqual(html, (root / "nfleTMP.htm").read_text(encoding="utf-8"))
            self.assertIn("<h1>Week 3 Picks</h1>", html)
            self.assertIn(PROJECTION.render_week(matchups, stats), html)
            first_matchup = matchups[0]
            self.assertIn(f'<!--FINAL-SCORE-{first_matchup["away"]}-{first_matchup["home"]}-->', html)
            self.assertIn('href="https://thenfledge.github.io/TheNFLEdge/"', html)
            self.assertIn('href="https://thenfledge.github.io/TheNFLEdge/archives/index.html"', html)
            self.assertIn('src="https://thenfledge.github.io/TheNFLEdge/images/NFLBAN26.jpg"', html)
            self.assertIn('src="https://thenfledge.github.io/TheNFLEdge/images/Hat3.png"', html)
            self.assertIn('<a class="site-banner-link" href="https://thenfledge.github.io/TheNFLEdge/"', html)
            self.assertNotIn("<!-- GAME-CARDS -->", html)
            validate.assert_called_once_with(3)
            manifest.assert_called_once_with(3, canonical)

    def test_manual_recovery_generates_complete_week_without_changing_rotation_or_archives(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            issue_path, state_path = self.write_active_state(root)
            viewport = root / "nfleTMP.htm"
            viewport.write_text("old viewport\n", encoding="utf-8")
            archive_dir = root / "archives" / "2026"
            archive_dir.mkdir(parents=True)
            archived_issue = archive_dir / "nfle26-16F.htm"
            archive_index = archive_dir / "26_NFLEArch.htm"
            archived_issue.write_text("archived issue\n", encoding="utf-8")
            archive_index.write_text("archive index\n", encoding="utf-8")
            handoff = root / "recovery-handoff.json"
            handoff.write_text(json.dumps(self.valid_projection_data()), encoding="utf-8")
            state_before = state_path.read_bytes()
            archives_before = {path.name: path.read_bytes() for path in archive_dir.iterdir()}

            with patch.object(PROJECTION, "ROOT", root), patch.dict(PROJECTION.os.environ, {"NFL_SEASON": "2026"}):
                PROJECTION.recover_projection(2026, 17, handoff)
                html = issue_path.read_text(encoding="utf-8")
                cards = BeautifulSoup(html, "html.parser").select("article.game-card")

                self.assertEqual(len(cards), 16)
                self.assertEqual(html, viewport.read_text(encoding="utf-8"))
                self.assertEqual(state_before, state_path.read_bytes())
                self.assertEqual(
                    archives_before,
                    {path.name: path.read_bytes() for path in archive_dir.iterdir()},
                )
                self.assertTrue((root / PROJECTION.RECOVERY_FILE_NAME).is_file())
                self.assertEqual(PROJECTION.load_recovery_state(2026, 17)["active_week"], 17)

    def test_manual_recovery_rejects_partial_duplicate_and_invalid_schedules_without_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            issue_path, state_path = self.write_active_state(root)
            viewport = root / "nfleTMP.htm"
            viewport.write_text("old viewport\n", encoding="utf-8")
            archive_dir = root / "archives" / "2026"
            archive_dir.mkdir(parents=True)
            archive_path = archive_dir / "nfle26-16F.htm"
            archive_path.write_text("archive unchanged\n", encoding="utf-8")
            handoff = root / "recovery-handoff.json"
            originals = {
                issue_path: issue_path.read_bytes(),
                viewport: viewport.read_bytes(),
                state_path: state_path.read_bytes(),
                archive_path: archive_path.read_bytes(),
            }
            cases = (
                ("partial", lambda data: data["matchups"].pop(), "expected 16"),
                ("duplicate", lambda data: data["matchups"].__setitem__(15, {**data["matchups"][0], "event_id": "duplicate-id"}), "duplicate matchup"),
                ("invalid", lambda data: data["matchups"][0].update({"home": "XXX"}), "invalid teams"),
            )

            with patch.object(PROJECTION, "ROOT", root), patch.dict(PROJECTION.os.environ, {"NFL_SEASON": "2026"}):
                for label, mutate, error in cases:
                    with self.subTest(schedule=label):
                        data = self.valid_projection_data()
                        mutate(data)
                        handoff.write_text(json.dumps(data), encoding="utf-8")
                        with self.assertRaisesRegex(ValueError, error):
                            PROJECTION.recover_projection(2026, 17, handoff)
                        self.assertEqual(originals, {path: path.read_bytes() for path in originals})
                        self.assertFalse((root / PROJECTION.RECOVERY_FILE_NAME).exists())


if __name__ == "__main__":
    unittest.main()