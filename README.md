# 🎁 Virtual White Elephant

A localhost white elephant gift exchange for about 10 people. Everyone adds an Amazon gift (≤ $20), and every gift stays an anonymous wrapped box until someone unwraps it. The game is time-boxed to fit inside an hour.

No dependencies: you only need Node.js 18 or newer.

```bash
npm start
```

The terminal prints three things:

- **Player link**: `http://localhost:3000`, plus a same-Wi-Fi address.
- **Host link**: `http://localhost:3000/host?key=…`. Keep it to yourself. The key is saved in `data/host-key.txt`.

## Running the party

1. **Before the call:** start the server and send players the link. Each person joins with their name and adds an Amazon link, a short gift name and the price. Optionally they can add an image link; if they don't, the server tries to fetch the product photo itself.
2. **Host:** open the host link. You'll see who has added a gift (never *what* the gift is). Use the 🔗 rejoin link if someone switches devices. **Start** becomes available once everyone has added one.
3. **Play:** the turn order is random. On your turn you either open a wrapped gift or steal an opened one. Everyone sees the unwrap and steal animations live.
4. **End:** player #1 gets a final swap. Then everyone sees what they're taking home and who brought it.

**Players outside your Wi-Fi:** `localhost` only reaches your own machine, so either:

- screen-share the host view and click on everyone's behalf (the host can play any turn), or
- expose the server with a tunnel, for example `npx localtunnel --port 3000` or `cloudflared tunnel --url http://localhost:3000`, and share that URL.

## Anonymity

- Gift details never leave the server until that gift is opened. Not even the host can see them.
- Wrapping paper, box shape and number are assigned at random when the game starts. They're never shown to the person who submitted the gift, so nobody can recognize their own box.
- If you pick the box holding your own gift, its contents are quietly swapped with another wrapped box. Since all wrapped boxes look equally anonymous, this gives nothing away.
- Who brought what is revealed only on the results screen (you can turn this off in settings).
- **Screen-sharing caution:** "👀 Peek at my gift" shows your own gift details, so don't click it while sharing.

## Fitting into an hour (defaults, adjustable in the host's ⚙️ settings)

| Setting | Default | Why |
|---|---|---|
| Turn timer | 2 min | A soft timer; it turns red when a turn runs over. You can also have it open a random gift automatically when time runs out. |
| Steals before a gift locks | 2 | Stops one gift from bouncing around forever. |
| Max steals per round | 3 | Caps how long a chain of steals can run. |
| ⚡ Lightning round | minute 40 | Steals switch off, so the last 20 minutes are opens only. |
| Time budget | 60 min | Shown on the game clock along with a projected finish time. |

Host dock during the game:

- **Pause:** freezes all clocks.
- **+1 min:** adds a minute to the current turn.
- **🎲 Random pick:** opens a random gift for the current player.
- **⚡ Steals off:** turns steals off right away.
- **↩ Undo:** reverses a misclick.
- **⏩ Finish now:** hands the remaining wrapped gifts out at random and ends the game.

Price limits can't be checked against Amazon, so the cap relies on the price each player enters. The game state is saved to `data/state.json`, so restarting the server mid-game doesn't lose anything.

## Development

```bash
npm test
```

- `game.js`: game rules (pure functions, unit tested)
- `server.js`: HTTP + Server-Sent Events
- `public/`: UI
