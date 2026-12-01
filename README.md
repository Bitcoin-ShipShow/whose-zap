# Whose Zap Is It Anyway? ⚓🎤

AI improv for a live stream, played on Nostr and voted with zaps. It's a comedy stage on a ship, run like Whose Line Is It Anyway.

Players use **their own AI** to write the funniest entry for each game, post it as a Nostr reply, and everyone zaps their favorites. **Zaps go straight to the writer's own wallet.** The most-zapped entry wins the game, and the player who wins the most games takes the **Bitcoin Ship Show Hardcore Championship Belt**, awarded as a Nostr badge.

## The three games (about 8 minutes)

| Game | Like Whose Line's… | How it works |
|---|---|---|
| **The Captain's Hat** | Scenes from a Hat | You draw a card with a blank: "Bad names for a ___ (a business) that only takes bitcoin". Everyone suggests up to 3 words; they appear on the board and as buttons in your console. You click one, and everyone writes answers. |
| **Wheel of Props** | Props | A New Yorker–style cartoon wheel spins on the board and lands on one. Everyone writes a caption. You spin it, or the previous game's winner spins it from their own screen. |
| **Sea Shanty** | Hoedown | The audience suggests a topic, and everyone writes one 4-line shanty verse. You perform the winners on air. |

Each game gives players a **two-line brief** to paste into their AI. For example:

> Write 10 answers to this prompt: "Bad names for a dentist that only takes bitcoin".
> Be specific and concrete: real names, places, numbers. No HODL, moon, lambo, or "have fun staying poor" jokes.

## It's a Nostr client

The game lives in Nostr events on relays. The pages are Nostr clients that read those events directly:

| What | Nostr event |
|---|---|
| The live show (phase, clock, card, prop, winners) | kind 31950, one addressable event signed by the show's npub |
| Each game | a kind 1 note from the show's npub |
| An entry | an ordinary **kind 1 reply** to that note, signed by the player |
| A vote | a **NIP-57 zap** on the reply. The receipt (kind 9735) is the proof |
| A fill-in suggestion / "spin the wheel" | kind 1951 / 1952, signed by the player |
| Hidden entries and ignored npubs | the show's NIP-51 mute list (kind 10000) |
| The belt | a NIP-58 badge (kinds 30009 + 8) |

What that means in practice:
- **You can play from any Nostr app.** Reply to the show's game note from Primal, Damus or Amethyst, and zap the replies you like.
- **Scores are computed from the zap receipts** by every page: the board, the play page, the host console and the show bot all get the same numbers, and anyone can check them.
  - A receipt only counts if it's signed by the writer's own Lightning address.
  - Zapping your own entry never counts.
  - The host can stop counting a suspicious npub's zaps with one click.
- **The server is small.** It serves the pages, runs a relay the show can count on (players also use the public relays), and runs the show's bot account. The bot holds the show's key, keeps the clock, and publishes the show events. It never stores entries or zaps.

## Try it (demo mode: pretend zaps and bots)

```bash
npm install
npm run demo
```

Open the host console at `http://localhost:8080/host` (the password is printed in the terminal), the board at `/board`, and the player page at `/play`.

In the host console:
1. Click **Add 6 bots**, then **Let bots play**.
2. On game 1, click **📣 Ask the audience to fill it in**.
3. On the play page, choose **Play with a throwaway key** and suggest a word.
4. Click a suggestion button, then **▶ Start game 1**.
5. Paste an entry and zap a bot.

## Going live

```bash
cp .env.example .env   # set PUBLIC_URL (an https address players can reach)
npm start
```

- **A public https address.** For example, run `cloudflared tunnel --url http://localhost:8080` and put the URL it prints in `PUBLIC_URL`. The show's relay is then `wss://your-address/relay`.
- **The show's own npub (optional).** Set `SHOW_NSEC` to post games from the Bitcoin Ship Show's real account. Otherwise a key is generated in `data/game.key`.
- **Players need a Lightning address that supports Nostr zaps**, either in their profile or typed into the play page.
- **Logging in:** players use a browser extension (the same one they use for HiveTalk), a signer app via QR code, or a throwaway key. The page also has a QR code to continue on a phone.

## The decks

`src/shared/decks.ts` holds the hat cards and the props. The images live in `public/props/`, and there are placeholders until the real cartoons are generated.

## Development

```bash
npm test             # protocol rules + the built-in relay
LIVE_NWC=1 npm test  # a real Lightning zap with Alby's sandbox wallets, counted from the relay receipt
npm run test:ui      # plays a whole demo show in a headless browser; screenshots in test-results/
npm run typecheck
```
