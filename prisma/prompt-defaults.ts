// SHA-256 of every earlier content that shipped in prompts/ for each prompt.
// Startup seeding replaces an active prompt version only when its content is
// one of these, that is, an unmodified earlier default. A prompt edited in the
// database matches nothing here and is left alone.
// When you change a prompt file, add the hash of the content it had before:
//   git show HEAD:prompts/<file> | sha256sum
export const SUPERSEDED_PROMPT_DEFAULTS: Record<string, readonly string[]> = {
  base: [],
  "incident_response.evaluator": [],
  "incident_response.generator": [
    "c8bcdad487d2e0b8ee602534abe9cf29620313aa6dfecf7b0274702632e70801"
  ],
  "lsat_logical_reasoning.evaluator": [
    "6d04e4e91d34d7aee552bf228a834902dac827ffe09096a7697a7d7806c0e02d"
  ],
  "lsat_logical_reasoning.generator": [
    "471e4d94332132d27f24bb65ee7ac81cde5dbb150bb02d2cc92b3ac7eee6c8e3",
    "01fee9d0b99edead6ecb3021753a7db164201291331d7d4b955fddbc130fe19f",
    "d61fcd84866a323953be007d7d45044cb85a369bec16bd0216504180dff6096e"
  ],
  "memo_extraction.evaluator": ["cf5a390228a87273ccf27e4abcb3366568a7642a332effe70655caadb76f3afb"],
  "memo_extraction.generator": [
    "bfebe69fc935d78c07a3fe6025ecf0a3a44ec21dabae7e57f1c7aa0aa005757f",
    "fdec4db7d350505a321f7c048abdbd414f848edd7142b3b0918d4fba05915786"
  ]
};
