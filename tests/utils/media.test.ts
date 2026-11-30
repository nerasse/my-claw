import { describe, test, expect } from "bun:test";
import { extractMediaRefs, refBasename, refsWithoutCopy, stripMediaRefs, stripMediaRefsStreaming, StreamingMediaStrip } from "../../src/utils/media.ts";

describe("MEDIA: refs", () => {
  test("a ref in prose is a file the agent sends", () => {
    expect(extractMediaRefs("voici le fichier\nMEDIA:/tmp/out.png").map((r) => r.path)).toEqual(["/tmp/out.png"]);
    expect(stripMediaRefs("voici le fichier\nMEDIA:/tmp/out.png")).toBe("voici le fichier");
  });

  /**
   * The system prompt teaches the format, so every message that *explains* it quotes it -- and the
   * model quotes markdown. Read as an intent, each quoted example became an attachment whose file
   * does not exist: drawn as an empty thumbnail when it looked like an image, as "<name> (deleted)"
   * otherwise, with the example cut out of the sentence around it (2026-09-14).
   */
  test("a ref inside an inline code span is prose, not a file", () => {
    const text = "l'agent ecrit `MEDIA:/tmp/out.png` dans son texte";
    expect(extractMediaRefs(text)).toEqual([]);
    expect(stripMediaRefs(text)).toBe(text);
    expect(stripMediaRefsStreaming(text)).toBe(text);
  });

  test("a ref inside a fenced block is prose, not a file", () => {
    const text = "par exemple :\n\n```\nMEDIA:/tmp/out.png\n```\n\nvoila";
    expect(extractMediaRefs(text)).toEqual([]);
    expect(stripMediaRefs(text)).toBe(text);
  });

  test("a fenced block keeps its refs when it is never closed", () => {
    const text = "```\nMEDIA:/tmp/out.png";
    expect(extractMediaRefs(text)).toEqual([]);
  });

  test("a real ref beside a quoted one still goes out", () => {
    const text = "voir `MEDIA:/tmp/a.png`\nMEDIA:/tmp/b.png";
    expect(extractMediaRefs(text).map((r) => r.path)).toEqual(["/tmp/b.png"]);
    expect(stripMediaRefs(text)).toBe("voir `MEDIA:/tmp/a.png`");
  });

  test("an unmatched backtick is prose, and does not hide the ref after it", () => {
    // Half a span is not a span: swallowing what follows would lose a real file.
    const text = "un backtick seul `\nMEDIA:/tmp/out.png";
    expect(extractMediaRefs(text).map((r) => r.path)).toEqual(["/tmp/out.png"]);
  });

  test("the streaming strip drops the ref and keeps the prose", () => {
    expect(stripMediaRefsStreaming("voici\nMEDIA:/tmp/out.png\net voila")).toBe("voici\n\net voila");
    // Held back while it could still grow into a ref, released once the next text proves it is not.
    expect(stripMediaRefsStreaming("une phrase MEDIA:/tmp/ou")).toBe("une phrase ");
  });
});

/**
 * The agent bolds the ref it sends, and the prose wraps it in a sentence. A path stops at the
 * file name, not at the markdown around it: read whole, the ref named a file that never existed
 * (`fr-CV.png**`), the copy failed silently, and a reopened thread drew the picture as
 * "fr-CV.png** (deleted)" -- with the asterisks in the label (2026-09-16).
 */
describe("MEDIA: refs bounded by the prose around them", () => {
  test("the emphasis around a ref goes with it", () => {
    const text = "Voila le rendu.\n\n**MEDIA:/tmp/out.png**";
    expect(extractMediaRefs(text).map((r) => r.path)).toEqual(["/tmp/out.png"]);
    expect(stripMediaRefs(text)).toBe("Voila le rendu.");
  });

  test("an italic ref is a ref too", () => {
    const text = "rendu : *MEDIA:/tmp/out.png*";
    expect(extractMediaRefs(text).map((r) => r.path)).toEqual(["/tmp/out.png"]);
    expect(stripMediaRefs(text)).toBe("rendu :");
  });

  test("a closing punctuation never lands in the path", () => {
    expect(extractMediaRefs("(voir MEDIA:/tmp/out.png)").map((r) => r.path)).toEqual(["/tmp/out.png"]);
    expect(extractMediaRefs("c'est ici MEDIA:/tmp/out.png.").map((r) => r.path)).toEqual(["/tmp/out.png"]);
    expect(extractMediaRefs("**MEDIA:/tmp/fr-CV-1.png**.").map((r) => r.path)).toEqual(["/tmp/fr-CV-1.png"]);
  });

  test("a parenthesis the file name opened is part of the name", () => {
    expect(extractMediaRefs("MEDIA:/tmp/rapport(1).pdf").map((r) => r.path)).toEqual(["/tmp/rapport(1).pdf"]);
  });
});

describe("the name a ref resolves by", () => {
  test("a ref written with its emphasis still names the file on disk", () => {
    // The copy failed, the ref kept its asterisks, and every reload said "deleted" about a picture
    // that never left /tmp (2026-09-16).
    expect(refBasename("/tmp/qa/fr-CV.png**")).toBe("fr-CV.png");
    expect(refBasename("/tmp/qa/fr-CV.png")).toBe("fr-CV.png");
  });
});

describe("the refs a read has to put right", () => {
  test("a ref the store already holds under its name needs nothing", () => {
    // The healing case: the ref kept its asterisks, the copy is there under the real name -- the
    // history finds it, and no second copy is made (2026-09-16).
    const refs = [{ path: "/tmp/qa/fr-CV.png**" }];
    expect(refsWithoutCopy(refs, new Set(["fr-CV.png"]))).toEqual([]);
  });

  test("a ref whose name the store does not hold is the one to copy back", () => {
    expect(refsWithoutCopy([{ path: "/tmp/qa/fr-CV.png**" }], new Set())).toEqual([{ path: "/tmp/qa/fr-CV.png**" }]);
    // A ref the log already paired with an id is fetched by id: nothing to copy.
    expect(refsWithoutCopy([{ path: "/tmp/qa/fr-CV.png", id: "abc" }], new Set())).toEqual([]);
  });
});

/**
 * The streaming strip must decide exactly what the one-shot strip decides, because the sealed
 * message is stripped once, one-shot, and the live bubble must not disagree with it. The machine
 * exists to keep that property without re-reading the whole answer on every token
 * (2026-11-30 freeze audit).
 */
describe("the streaming strip machine", () => {
  const feed = (text: string, sizes: number[]): string => {
    const strip = new StreamingMediaStrip();
    let visible = "";
    let at = 0;
    let i = 0;
    while (at < text.length) {
      const size = sizes[i % sizes.length]!;
      i += 1;
      visible = strip.push(text.slice(at, at + size));
      at += size;
    }
    return visible;
  };

  const cases: Array<[string, string]> = [
    ["prose seul, pas de ref", "une reponse normale qui arrive token par token"],
    ["un ref en prose", "voici\nMEDIA:/tmp/out.png\net voila"],
    ["un ref inline reste", "l'agent ecrit `MEDIA:/tmp/out.png` dans son texte"],
    ["fence fermee garde ses refs", "par exemple :\n\n```\nMEDIA:/tmp/out.png\n```\n\nvoila"],
    ["fence jamais fermee garde ses refs", "```\nMEDIA:/tmp/out.png"],
    ["ref a cote d'un cite", "voir `MEDIA:/tmp/a.png`\nMEDIA:/tmp/b.png"],
    ["backtick seul puis ref", "un backtick seul `\nMEDIA:/tmp/out.png"],
    ["emphasis autour du ref", "voici **MEDIA:/tmp/fr-CV.png** et voila"],
    ["fence tildes", "~~~\nMEDIA:/tmp/x.png\n~~~\napres"],
    ["fence indentee", "  ```\nMEDIA:/tmp/x.png\n  ```\napres"],
    ["ref et texte sur la meme ligne", "une phrase MEDIA:/tmp/ou.png la suite"],
    ["plusieurs refs", "a MEDIA:/tmp/a.png b MEDIA:/tmp/b.png c"],
    ["ref colle a une punctuation", "voir MEDIA:/tmp/a.png, puis MEDIA:/tmp/b.png."],
    ["fence ouvre et referme ligne unique", "```code MEDIA:/x``` apres"],
    ["backticks doubles inline", "``MEDIA:/x`` et MEDIA:/tmp/y.png"],
  ];

  for (const [name, text] of cases) {
    test(`decides like the one-shot strip: ${name}`, () => {
      // The streaming variant without its tail hold is the one-shot decision, untrimmed -- and the
      // machine never trims either: the streamer emits prefixes, and a trim would eat a space the
      // next token still needs.
      const once = stripMediaRefsStreaming(text);
      for (const sizes of [[1], [3], [7], [2, 11, 5]]) {
        expect(feed(text, sizes)).toBe(once);
      }
    });
  }

  test("a fragment that could still grow into a ref is held back", () => {
    const strip = new StreamingMediaStrip();
    expect(strip.push("une phrase MED")).toBe("une phrase ");
    expect(strip.push("IA:/tmp/")).toBe("une phrase ");
    // The ref completed: it is a file the agent is sending, so it goes away entirely.
    expect(strip.push("out.png et la suite")).toBe("une phrase  et la suite");
  });

  test("a completed ref is removed the moment it is complete", () => {
    const strip = new StreamingMediaStrip();
    expect(strip.push("voici MEDIA:/tmp/out.png ")).toBe("voici  ");
    expect(strip.push("la suite")).toBe("voici  la suite");
  });

  test("a ref whose backtick closer has not arrived is held back", () => {
    const strip = new StreamingMediaStrip();
    expect(strip.push("voici `MEDIA:/tmp/out")).toBe("voici ");
    expect(strip.push(".png` voila")).toBe("voici `MEDIA:/tmp/out.png` voila");
  });

  test("reset drops the segment", () => {
    const strip = new StreamingMediaStrip();
    strip.push("MEDIA:/tmp/a.png\n");
    strip.reset();
    expect(strip.push("prose")).toBe("prose");
  });
});
