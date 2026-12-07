# Pausing

Sometimes you could not act on a restock even if it happened: you are asleep, on a plane, on
holiday. Pause stargazer for that time and it stays quiet instead of reserving items and ringing
your phone.

## From the dashboard

Press **Pause** in the masthead.

- **Pause for** 1 hour, 4 hours, 8 hours, 1 day, 3 days or 1 week starts right away.
- **From / Until** pauses between two dates. A start in the future schedules the pause; leave it at
  now to start immediately.

While paused, the log reads *Not observing until …*, the clock shows *paused until …*, and **Look
now** is disabled. **Resume now** ends the pause early; a scheduled pause shows **Cancel it**.

## What happens

| When | What stargazer does |
|---|---|
| The pause begins | Stops every running alert: cancels the Pushover emergency, releases holds in stargazer's own cart, and puts the products back to watching. Holds in your cart expire on their own. |
| During the pause | Nothing at all: no requests to the shop, no reservations, no notifications. |
| The pause ends | Looks right away. A product that is still in stock is reserved and alerted as a fresh restock. |

The check loop wakes up exactly at the pause's start and end, so neither waits for the next
interval. Pauses can last up to a year.

## From the API

The dashboard uses the same API, so scripts and home automations can pause stargazer too. Every
call needs a dashboard session cookie (sign in with `POST /api/login {password}` first).

```http
PUT /api/pause
Content-Type: application/json

{ "from": null, "until": 1798300800000 }
```

`from` and `until` are epoch milliseconds; `from: null` means now. `DELETE /api/pause` resumes or
cancels. Both answer with the full status, whose `pause` field is `{from, until}` or `null`.
