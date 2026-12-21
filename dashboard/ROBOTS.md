# Cleaning map

`#robots` shows where the Roomba and Braava jet cleaned, drawn on a top-down render of the house, by day, week or month.
Opening a day replays its run, with the family's pets reacting to the robot. A Robots card on the home page opens it,
and the morning after a run the home page shows the map once by itself.

## How the data gets there

- `api/robots.js` serves the runs (last 120 days) and the private images. Everything needs a family sign-in.
  Data lives in the app's Vercel Blob store (`lib/robot-store.js`), not in the database: one JSON blob of runs,
  one of sync state, and the images under unguessable URLs that only the function reads.
- New runs come from the iRobot cloud (read-only): a daily Vercel cron calls `/api/robots?sync=1`, and a signed-in
  visit asks for a refresh when the data is more than 3 hours old (at most one attempt every 2 hours).
- `lib/irobot.js` signs in and makes signed requests; `lib/robot-sync.js` adds runs it has not seen;
  `lib/robot-placement.js` places each run's cleaned cells on the floor plan.
- The Braava keeps one frame per saved map: `braavaFits` in the placement config has a fit per map id, and each run
  is re-anchored on its own dock (a map can be re-saved turned around). A run on a map with no fit uses the newest
  fit, and is not drawn at all if that puts it largely outside the house. After re-mapping the Braava, fit the new map
  and run `relay/replace_braava.js` to re-place the runs already stored.
- The robots do not report where they are while cleaning, only the area cleaned once a run ends. The replay route
  and the pets are animation over that area.

## Private files (not in this repository)

The floor plan render, the pet and robot sprites, and the placement config describe the inside of the house.
They live in the app's Vercel Blob store, uploaded with:

    BLOB_READ_WRITE_TOKEN=... node scripts/robots-upload.js <folder with plan/ and recordings/>

## Vercel environment variables

| Name | What |
|---|---|
| `IROBOT_EMAIL`, `IROBOT_PASSWORD` | the iRobot account used by the iRobot Home app |
| `CRON_SECRET` | any long random string; Vercel sends it with the daily cron |
| `BLOB_READ_WRITE_TOKEN` | already set by the Blob store |
| `IROBOT_APP_ID` | optional; by default a stable id is derived from the account email |
