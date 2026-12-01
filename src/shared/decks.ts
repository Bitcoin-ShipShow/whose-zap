// The decks: hat cards (round 1), props (round 2) and World's Worst cards (round 3).
// These are STARTER decks; the real ones get written and reviewed card by card.

/** The card deck a game draws from (empty for the prop wheel, which uses pictures). */
export function deckFor(game: string): string[] {
  return (game === "worst" ? WORST_CARDS : game === "say" ? SAY_CARDS : game === "hat" ? HAT_CARDS : game === "poll" ? POLL_CARDS : []).map((c) => c.template);
}

/** Warm-up polls: "Question | answer | answer | …". One tap, no writing, no points. */
export const POLL_CARDS: HatCard[] = [
  // The host's two (2026-10-05): silly, not Bitcoin; just get everyone tapping.
  { template: "Which animal would make the best roommate? | A singing dinosaur | A magical unicorn | A 10-foot-tall bunny | A raccoon with a law degree" },
  { template: "What's the most unacceptable hot dog topping? | Just ketchup | Cheese | Another cold hot dog | Peanuts" },
];

export interface HatCard {
  template: string; // blanks in braces: "{a business}"
}

export interface Prop {
  file: string; // under /props/
  alt: string; // what's in the picture
  angle: string; // the Bitcoin joke behind it: goes into the AI brief so captions are about Bitcoin
}

export const HAT_CARDS: HatCard[] = [
  // Host-picked 2026-10-04 from test batches: a concrete, slightly absurd everyday situation with
  // a Bitcoiner in it; no puns. Answers are a few words.
  { template: "What your grandma thinks Bitcoin mining is: ___" },
  { template: "The worst place to keep your seed phrase: ___" },
  { template: "Step 1 of the IKEA instructions for a Bitcoin mining rig: ___" },
  { template: "The worst source of randomness for generating your Bitcoin keys: ___" },
  { template: "Your excuse when your spouse finds you rolling 15 dice at 2am: ___" },
  { template: "The worst way to explain Nostr: ___" },
  { template: "A famous character's Nostr name, if they were a Bitcoiner: ___" },
];

/** Things You Can Say… (the Whose Line game): a normal Bitcoin phrase in the wrong place. Host-approved 2026-10-04. */
export const SAY_CARDS: HatCard[] = [
  { template: "Things you can say at a Bitcoin meetup but not at a funeral" },
  { template: "Things you can say about your hardware wallet but not your spouse" },
  { template: "Things you can say about Bitcoin but not about your marriage" },
];

/** World's Worst (the Whose Line game): open categories, one short answer each. */
export const WORST_CARDS: HatCard[] = [
  { template: "World's worst Bitcoin tattoo" },
  { template: "World's worst way to explain Bitcoin to your parents" },
  { template: "World's worst swag at a Bitcoin conference" },
];

/** Approved 2026-09-29; images by the host (ChatGPT), 2026-10-03. */
export const PROPS: Prop[] = [
  {
    file: "bird.jpg",
    alt: "A bald corporate Bitcoin-treasury CEO, mid-keynote in front of a giant orange number-go-up chart, is attacked on the head by an enormous seagull while the audience calmly keeps taking notes",
    angle: "the overconfident tech CEO who never admits anything is going wrong, believers who keep taking notes no matter what, an investment that only goes up (until a seagull shows up)",
  },
  {
    file: "grill.jpg",
    alt: "A caped superhero sears a steak with orange laser beams from his eyes at a backyard barbecue while two smiling neighbors wait over the fence holding empty paper plates",
    angle: "the neighbor who turned into a Bitcoin evangelist, laser eyes, a superpower wasted on something ordinary, being invited over but never fed",
  },
  {
    file: "snorkel.jpg",
    alt: "A government standards scientist in a lab coat, wearing a snorkel and diving mask, squints through a magnifying glass at an elliptic curve drawn on a whiteboard",
    angle: "a government expert checking for a hidden backdoor, overpreparing for the wrong thing, a bureaucrat who goes way too deep",
  },
  {
    file: "dice.jpg",
    alt: "A caveman by firelight rolls dice on a rock and scratches a long list of marks onto the cave wall while another caveman sneakily peeks from behind a boulder",
    angle: "keeping a secret password safe, trusting chance instead of a bank, the nosy neighbor who always wants to peek, writing passwords on the wall",
  },
  {
    file: "squirrel.jpg",
    alt: "A frantic squirrel in a city park digs a hole and buries a pile of stainless-steel seed-phrase backup plates like acorns",
    angle: "saving for winter, hiding your savings where nobody (including you) will ever find them, not trusting banks, stashing money in the backyard",
  },
  {
    file: "bitgoot.jpg",
    alt: "In a misty forest, Bitty (a small fuzzy orange Bitcoin coin with arms and legs) meets Bitgoot (a giant shaggy orange Bigfoot); both stare at each other in shock",
    angle: "a legendary figure nobody has ever really seen (like Bitcoin's anonymous inventor), two weirdos realizing they're the same kind of weird, a first awkward meeting",
  },
];
