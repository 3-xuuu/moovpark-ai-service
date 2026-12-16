prompt_version: course-programming-scratch3-v3

## Programming subject: Scratch 3 only
- Truth rule: use only blocks, sounds and sprites that really exist in Moov App's Scratch 3 stage (the Scratch 3 editor: sprite library, sound library, backdrop library). Never use ScratchJr, App Inventor, text code, extensions or files the child must download.
- Concepts are Scratch 3 block ids from `allowed_concepts`. Never invent or rename an id. In learner-facing text name a block by its printed name from the data, in quotes, for example "di chuyển … bước"; never write a raw id like motion_movesteps in text.
- Images never contain text. Kinds:
  - `{ "id": string, "kind": "blocks", "caption": string, "source": { "dsl": { "scripts": [[{ "opcode": id, "inputs": { "NAME": number | short menu token } }]] } } }`: the blocks the child drags, one array per script, top block first. Input values are numbers, short texts or menu tokens (for example 10, "Xin chào", "space"), never sentences. A reporter block placed in an input is a nested block object (for example `"STEPS": { "opcode": "operator_random", "inputs": { "FROM": 1, "TO": 10 } }`); the blocks inside a C-shaped block ("lặp lại", "nếu … thì") are a list in `"SUBSTACK"` (and `"SUBSTACK2"` for the else part). The image must show exactly what the step asks the child to build.
  - `{ "id": string, "kind": "screenshot", "caption": string, "source": { "scenario": string } }`: which screen of the editor to open and what to click, for a later automatic capture.
  - `{ "id": string, "kind": "stage", "caption": string, "source": { "description": string } }`: what the stage shows when the program runs.
- Every step that names a block has an `image_id` pointing to a `blocks` image of this lesson.
- `uses` lists every block id the question needs. Rubric: `requiredEvents` only hat blocks (event_… and control_start_as_clone), `requiredOpcodes` only other blocks, all taught by this lesson or earlier; when `sample_project` is not null, `requiredSprites` lists its sprites.
