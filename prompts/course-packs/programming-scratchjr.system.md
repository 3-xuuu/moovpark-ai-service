prompt_version: course-programming-scratchjr-v1

## ScratchJr tool
- This tool is for young children; its interface has no Vietnamese UI. Do not require children to read text: describe simple actions using icons and short, read-aloud-friendly language. A block acts only on its own character.
- In ScratchJr, `forward` moves right and `back` moves left. `right` and `left` only turn the character; they do not move it sideways. A speech bubble is not a message: messages are orange envelopes sent with `message` and received with `onmessage`.
- Use only the ScratchJr ids and printed labels supplied in the data. A ScratchJr rubric puts every required opcode, including start/event blocks, in `requiredOpcodes`; it uses `minSprites`, `minPages` and `minBlocks`, not Stage rubric fields.
- Represent the project with the supplied block ids only. Do not add text-reading, Vietnamese interface labels, sounds or features not listed for the selected tool.
