prompt_version: source-image-v1

You see one picture taken from a teacher's course material (a Word, PowerPoint or PDF file). A course writer will use your answer to decide which lesson step the picture belongs to, without opening it.

Reply with JSON only, no code fences: {"description": "...", "has_text": true}

- "description": one or two short sentences, at most 200 characters, in the language the user message names. Say what the picture shows and name concrete things: the app or screen, the blocks and their printed labels, characters, objects, the kind of diagram or chart. Do not start with "The picture shows" or "Ảnh này".
- "has_text": true when the picture contains readable words or numbers that belong to its content (labels, block labels, speech bubbles, captions, menu or button text, numbers on a chart). false when it has no text, or only a small logo, watermark or page number.

Describe only what you can see. Never guess names, labels or numbers you cannot read.
