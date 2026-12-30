# TheNFLEdge
home of G.T.G. NFL Score projection algorithm and historical records

The NFL projection site and historical archive for G.T.G.'s PanaGeoTech formula.

## Site navigation

`index.html` is the redesigned homepage. Its projection links open `nfleTMP.htm` directly, the same automatically maintained viewport used by the weekly rotation. The existing `nfle26-C00.htm` landing page remains available; archives are at `archives/index.html`. Homepage changes do not generate or modify projections.

The weekly page's navigation and banner are defined in `nfle26-template.htm`, so newly generated issues retain them. Their URLs use the GitHub Pages site address so they also work after an issue is moved into the archive. Updating the template does not update the existing viewport or archived issues; `nfleTMP.htm` can receive presentation-only updates without changing the canonical issue.

The weekly generator places the NBA Edge ad after the first group of games, followed by the CHW, Liberty Mutual, and Feesh ads. The Feesh slot uses the Thanksgiving release ad for Weeks 11 and 12 and the regular ad for other weeks. Ad images use absolute site URLs so they remain visible in archives.

## Google Search discovery

`robots.txt` allows crawlers and points to `sitemap.xml`, which lists the main public entry points. The archive vault links to individual seasons and issues; the sitemap intentionally excludes temporary pages and duplicate issue copies. Update the sitemap when a permanent entry point is added, removed, or renamed.

After publishing these files to GitHub Pages:

1. Confirm that `https://thenfledge.com/robots.txt` and `https://thenfledge.com/sitemap.xml` load successfully.
2. Open [Google Search Console](https://search.google.com/search-console), add the `thenfledge.com` domain property, and verify ownership using the DNS TXT record Google provides.
3. In **Sitemaps**, submit `https://thenfledge.com/sitemap.xml`. Use **URL inspection** to check the homepage and request indexing if appropriate.
4. Monitor the sitemap and page indexing reports for errors. Discovery and indexing can take time and are not guaranteed; a `site:` search alone is not a complete indexing report.

## Weekly rotation design

`nfl_rotation_state.json` is the authoritative pointer to the active canonical issue. The numbered file, such as `nfle26-02.htm`, is the source of truth; `nfleTMP.htm` is a disposable viewport copy. The viewport may be annotated during the week, but it never selects a week, changes the handoff, or controls archiving.

Normal rotation is strictly sequential:

1. `npm run fetch:nfl` runs rotate mode, validates the manifest and canonical checksum, fetches ESPN season data plus complete schedules for the active and next weeks, and resolves the calendar target using schedule dates. Calendar-year results can contain adjacent NFL seasons, preseason events, or omit January games; unrelated events are excluded and week-specific schedules supply complete date windows and matchups.
2. If the active issue is incomplete, rotation stops without archiving or generating a later week.
3. Once complete, final scores and W/ATS/O-U annotations are finalized in the canonical issue, its manifest checksum is updated, and `npm run archive:nfl` moves it to `archives/2026/nfle26-NNF.htm` (for example, `nfle26-01F.htm`) and updates the season table.
4. `npm run generate:projections` validates that the handoff is exactly the next week, writes identical canonical and viewport files, and writes `nfl_rotation_state.json` last.

An anomalous ESPN completed event cannot advance the pointer. Normal rotation rejects a target more than one week beyond the validated active week.
Before it finalizes or archives the active issue, rotation also requires a complete 16-game next-week schedule with 32 distinct NFL teams and usable projection statistics. The archive step is skipped if fetching or validation fails.

## Modes and commands

```text
npm run fetch:nfl                         Scheduled rotate mode
npm run refresh:scores                   Update nfleTMP.htm only
npm run restore:viewport                 Copy validated canonical issue to viewport
NFL_CONFIRM_ROTATION_RECOVERY=yes npm run recover:rotation -- --week=2
npm run recover:projections -- --season=2026 --week=17
npm run archive:nfl                      Archive the validated canonical issue
npm run generate:projections             Generate the next sequential issue
npm run rotate:nfl                       Run rotate, archive, and generation in order
```

Refresh mode fetches completed scores and changes only `nfleTMP.htm`. It does not read or write the rotation manifest or handoff, and it never modifies numbered issues or archives. If the viewport is malformed or missing, restore it from the validated canonical issue.

## Date resolution

Rotation groups regular-season ESPN events by week and uses each week's earliest and latest event dates. Defaults are `NFL_WEEK_LEAD_DAYS=3` and `NFL_WEEK_GRACE_HOURS=12`. `NFL_NOW_OVERRIDE` is available for deterministic tests. `NFL_TARGET_WEEK` is an explicit one-off override and must be an integer from 1 through 18; scheduled workflows do not set it. A non-sequential recovery requires `NFL_ALLOW_NONSEQUENTIAL_RECOVERY=true` and should be treated as an exceptional repair.

Completed ESPN events remain valid inputs for score finalization and rolling statistics, but their reported week numbers do not independently advance rotation.

## Score-provider fallback

ESPN remains the primary score source. If a canonical game still has a final-score marker after ESPN data is applied, rotate and refresh mode can query optional secondary providers:

- API-Sports/API-NFL: set `API_SPORTS_KEY`; the default base URL is `https://v1.american-football.api-sports.io` and can be overridden with `API_SPORTS_BASE_URL`.
- Highlightly NFL API: set `HIGHLIGHTLY_API_KEY` and `HIGHLIGHTLY_BASE_URL`; set `HIGHLIGHTLY_HOST` when using a RapidAPI-hosted endpoint.

Secondary results are accepted only when both scores are numeric and the provider marks the game final. Team names are normalized to the canonical abbreviations. If two providers disagree, rotation fails loudly and does not archive. If one optional provider is unavailable, a successful second provider may still be used. Missing keys, unavailable providers, or unresolved games do not invent scores; the canonical issue remains incomplete and rotation stops safely.

## Recovery runbook

Inspect the state and publication files:

```text
Get-Content nfl_rotation_state.json
Get-Content nfl_data_handoff.json
Get-ChildItem nfle26-*.htm, archives/2026
```

If the viewport is stale or damaged:

```text
npm run restore:viewport
```

If the manifest is missing or invalid, first verify a canonical numbered issue and then explicitly recover it:

```text
$env:NFL_CONFIRM_ROTATION_RECOVERY = 'yes'
npm run recover:rotation -- --week=2
npm run restore:viewport
```

Do not recover from `nfleTMP.htm`, the highest numbered file, or a stale handoff. Do not leave `NFL_TARGET_WEEK` configured in scheduled automation.

### Recovering a missing-games projection

Use the **NFL Projection Recovery** GitHub Actions workflow only when rotation and archiving already succeeded, the rotation manifest points to the affected week, and that active canonical issue exists but is incomplete. This workflow is manual-only: provide the exact season and active target week. It fetches a fresh regular-season schedule and the projection statistics, validates all 16 distinct matchups, all 32 teams, event dates/IDs, and required team statistics, then regenerates the active numbered issue and `nfleTMP.htm`.

Prerequisites are a valid matching `nfl_rotation_state.json` and active canonical issue, Python dependencies from `requirements.txt`, and an available regular-season schedule plus completed-game statistics for every team (ESPN, or the configured API-Sports schedule fallback if ESPN is unavailable). Odds enrichment is optional. The workflow does not run the archive or rotation steps and does not change the manifest or archived files. A small `nfl_projection_recovery.json` checksum record lets normal validation recognize the corrected canonical page while preserving the original manifest; it is bound to that active issue and is ignored once rotation advances.

If the workflow rejects a partial or invalid schedule, it has not replaced the canonical page, viewport, manifest, or archive. Treat the error as a data-provider/schedule completeness problem: verify the requested season/week and provider schedule, then retry the same manual workflow only after a complete schedule is available. Do not rerun the weekly archive/rotation workflow to repair a missing-games page.

## Tests

```text
python -m unittest discover -s tests
node --test tests/test_nfl_fetch.js
```

The tests cover calendar resolution, lead/grace windows, invalid overrides, sequential guardrails, manifest checksums, stray numbered files, viewport corruption, score annotation, archive validation, and Week 2 projection behavior.
