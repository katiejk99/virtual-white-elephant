# 🎁 Virtual White Elephant

A localhost white elephant gift exchange for about 10 people. Everyone adds an Amazon gift (≤ $20), and every gift stays an anonymous wrapped box until someone unwraps it. The game is time-boxed to fit inside an hour.

No dependencies: you only need [Node.js](https://nodejs.org) 18 or newer.

## Party night (everyone on their own device)

Right before the call, on your laptop:

```bash
npm run share
```

After about 10–20 seconds it prints:

- **📣 A public link** (`https://something-random.trycloudflare.com`) to paste in the call chat. It also appears in your host view with a Copy button.
- **🎩 Your host link** (`http://localhost:3000/host?key=…`). Open this one yourself and keep it private. It can start, pause, undo and reset the game.

Then:

1. Everyone opens the public link, enters their name and adds their gift: an Amazon link, a short gift name and the price (≤ $20). Allow about 5 minutes for this.
2. Your host view shows who has added a gift (never *what* the gift is). **Start** becomes available once everyone has added one.
3. Play: the turn order is random. On your turn you either open a wrapped gift or steal an opened one. Everyone sees the unwrap and steal animations live.
4. End: player #1 gets a final swap, then everyone sees what they're taking home and who brought it.

Good to know:

- The public link comes from Cloudflare's free "quick tunnel". There's no account to create, and it downloads automatically the first time.
- Your laptop is the server, so **keep that terminal window open and the laptop awake** until the game ends.
- The link changes every time you restart, so only send it out once it's running.
- If the laptop restarts mid-game, run `npm run share` again. The game picks up where it left off, but since the link changed, players won't be recognized automatically. Open **🔗 Rejoin links** in the host bar and send each person their personal link.
- The same rejoin links help if someone switches devices or closes their browser.

To try it out on your own first, run `npm start` and open `http://localhost:3000` (use a private window as a second player).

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
