// Material for demo-mode bots, so one person can try a whole show alone.
import type { GameType } from "../shared/protocol.ts";

export const BOT_NAMES = ["Satoshi's Intern", "Laser Eyes Larry", "HODL Hannah", "Mempool Mike", "Relay Rita", "Zap Zelda", "Nonce Nick", "Pleb Patty", "Block Height Bob", "Orange Pill Olga", "Cold Storage Carl", "Npub Nancy"];

export const BOT_WORDS = ["a dentist", "a llama farm", "the DMV", "a submarine", "grandma", "a funeral home", "a car wash", "the Pope", "a hot dog stand", "a yoga studio", "a pirate", "a ferry captain"];

export const BOT_LINES: Record<GameType, string[]> = {
  hat: [
    "Proof of Plaque",
    "Satoshi's Root Canal: we don't trust, we verify your flossing",
    "Cold Storage Dental: your smile, your keys",
    "The 21 Million Tooth Club",
    "Mempool Molars: no confirmation, no appointment",
    "Nonce Sense Family Dentistry",
  ],
  prop: [
    "\"I said stack SATS, Gerald, not SLATS.\"",
    "The keynote was going great until the seagull asked about proof of reserves.",
    "\"Medium rare, and don't you dare fiat-grill it.\"",
    "Turns out the entropy was the friends we made along the way.",
    "\"Your seed phrase is safe with me,\" said the parrot, to everyone.",
    "Somewhere a NIST scientist is still looking for the backdoor.",
  ],
  poll: [],
  say: [
    "We're still early",
    "I keep it in cold storage",
    "Never selling",
    "Just stack and wait",
  ],
  worst: [
    "Congrats on the million! Anyway, the IRS is in the lobby.",
    "I accept Bitcoin, but only paper wallets I printed myself. At Kinko's.",
    "Remember those 24 words I said I'd write down? Funny story.",
    "Fiat Is Fine, Actually: a 90-minute keynote with no slides.",
    "I put the bill in a multisig. You hold one key, the waiter has the other two.",
  ],
};
