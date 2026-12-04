# event-automation-worker

A Cloudflare Worker that handles sign-ups for live online events at an online school. It registers each person with the meeting provider, writes them to the CRM and the email tool, sends reminders on a schedule, and serves add-to-calendar files. It replaced a set of no-code automations, and ran beside them in a shadow mode until its results matched.

This is a generic version of a system I built and run in production. Names and data are invented.

## How it works

```mermaid
flowchart TD
    A[Sign-up form or community RSVP] -->|POST /hooks/signup| B{MODE}
    B -->|forward| C[Relay to the legacy automation]
    B -->|shadow| D[Relay to the legacy automation]
    D --> E[Dry run: reads only, planned writes logged to D1]
    B -->|live, or event in LIVE_EVENT_IDS| F{Already registered?}
    F -->|yes| G[Ignore the repeat]
    F -->|no| H[CRM contact]
    H --> I[Read the event from the meeting provider]
    I --> J[Register the person, get the join link]
    J --> K[Save reminder times and calendar links in D1]
    K --> L[Registered event to the email tool]
    M[Cron every 5 minutes] --> N[Due reminders from D1]
    N --> O[Bulk events to the email tool]
    O --> P[Mark sent in D1]
```

## The parts worth reading

- **Shadow mode.** `MODE` has three values. `forward` relays every webhook to the old automation. `shadow` relays it too, then runs the whole pipeline with real reads and logged writes: each write step is stored on the row as `{ planned: <request> }`. `GET /admin?view=shadow` lists those rows, so they can be checked against what the old automation did before anything is switched. `live` does the work and relays nothing. `LIVE_EVENT_IDS` runs chosen events live in any mode, so the new path can be proven on one test event first.
- **Duplicate protection.** Live rows carry `idem_key` = email plus event id, with a UNIQUE index. A repeat webhook for someone already registered is ignored, one that arrives while the first run is still going is ignored, and a failed or dead earlier attempt is retried on the same row. Two webhooks at the same moment are caught by the index. Events sent to the email tool carry a `unique_id`, so a retried run never sends a second confirmation or reminder.
- **Failure handling.** If the relay to the old automation fails, the webhook gets a 502, so the sender retries instead of losing the sign-up. Registration gets one retry on 429 or 5xx, and one retry with a placeholder last name when the event requires one. A CRM failure marks the row `partial` but does not stop the registration. A failed bulk reminder call leaves its rows pending for the next run.
- **Reminders.** One day before, on the day, and 10 minutes before. The day-of reminder goes at 09:00 in the person's own time zone when it is known, otherwise 2 hours before the start. Reminders that would arrive too late are skipped, not sent.
- **Calendar files.** `/ics` builds an RFC 5545 file with proper escaping, 75-byte line folding and a stable UID. `/add` sends Android to Google Calendar and gives everyone else a choice, including a `webcal://` link for iOS.

## Run the tests

Needs Node 22.13 or newer. There are no dependencies to install.

```bash
npm test
```

The tests use Node's built-in test runner. D1 is replaced by Node's built-in SQLite, loaded with the same `schema.sql`, and `fetch` is mocked, so nothing leaves the machine. The SQLite stand-in also enforces D1's limit of 100 bound parameters per statement.

## Deploy your own

1. `npx wrangler d1 create event-automation` and put the id in `wrangler.toml`.
2. `npx wrangler d1 execute event-automation --remote --file=schema.sql`
3. Set the secrets listed at the bottom of `wrangler.toml` with `npx wrangler secret put NAME`.
4. Point the client paths in `src/clients.js` at your meeting provider, CRM and email tool.
5. `npx wrangler deploy`, with `MODE = "shadow"` to start.

For local runs, copy `.env.example` to `.dev.vars`.

## Layout

| Path | What it does |
|---|---|
| `src/index.js` | Routes requests, checks keys, picks the mode, relays to the legacy automation, admin views, cron entry |
| `src/signup.js` | The sign-up pipeline, duplicate protection and the shadow dry run |
| `src/clients.js` | REST calls to the meeting provider, CRM and email tool, with the registration retries |
| `src/schedule.js` | Reminder times, time-zone handling and calendar links |
| `src/reminders.js` | The cron job: due reminders in bulk, then mark them sent or skipped |
| `src/calendar.js` | `.ics` file and add-to-calendar page |
| `schema.sql` | D1 table and indexes |
| `wrangler.toml` | Worker config with placeholders |
| `test/` | Tests, a D1 stand-in and fake services |

## License

MIT. See [LICENSE](LICENSE).
