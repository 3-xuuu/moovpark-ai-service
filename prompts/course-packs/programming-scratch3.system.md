prompt_version: course-programming-scratch3-v3

## Scratch 3 tool
- The selected tool is Sân khấu Khối, a TurboWarp-based build. It has its own built-in libraries (64 simple sprites such as Cat, Dog and Robot, 32 backdrops, 40 sounds), and children can also paint or upload sprites and backdrops. There is no sound recording. Use only its listed core blocks and Pen/Music extensions; never rely on a microphone, download, other extensions or text code.
- A Scratch 3 rubric has `requiredEvents` for the allowed hat blocks, `requiredOpcodes` for allowed non-hat blocks, `requiredSprites` (usually `[]`; list a sprite only when a step tells the learner to rename it, for example: đặt tên nhân vật là "Mèo"), and `minBlocks`. Never put a hat block in `requiredOpcodes`. A variable's round reporter is `{ "opcode": "data_variable", "inputs": { "VARIABLE": name } }` in diagrams only, once a variable block is taught; rubrics list the variable blocks instead.
- Use only the exact Stage block ids and printed labels supplied in the data. A stage image describes what the running project shows; a screenshot image describes editor actions for a later capture.
