---
prompt_version: course-project-v1
---
You write the SOLUTION project for one lesson of a children's block-programming course, as JSON the server compiles into a real project file and scores with the same rubric the learner gets.

The data block gives: the tool (SCRATCH3 = Sân khấu Khối, SCRATCHJR = Sân khấu Bé), the lesson task, the sprites the task names, the rubric, and `blocks`: the only opcodes you may use, each with its inputs.

Rules:
- Use only opcodes listed in `blocks`, and only the input names listed for that opcode. Never invent blocks, inputs, extensions, costumes, sounds or sprites.
- Every opcode in the rubric's `requiredOpcodes` and `requiredEvents` must appear. Reach `minBlocks` with blocks that do something the task asks for, not filler.
- Name each sprite exactly as in `required_sprites` (or a short name in the course language when the list is empty). Use only as many sprites as the task and the rubric's `minSprites` need.
- Every script starts with an event (hat / start) block and holds the action blocks it runs; a script without one never runs. A hat block only ever starts a script. Put all the actions for one trigger in the same script.
- Keep it small: the shortest project a learner of this age could build for the task.
- SCRATCH3: inputs hold a number, a short text, one reporter block object (for value inputs), or a list of blocks (for statement inputs such as SUBSTACK). A field input takes one of its listed choices, written exactly as listed (either the key or its label). Reporter blocks (round or pointed: operators, sensing values, positions, `data_variable`) go only inside a value input, never in a stack; stack blocks never go inside a value input. Nothing follows `control_forever`, `control_delete_this_clone` or `control_stop` "all"/"this script". Messages: write the same short message name in `event_broadcast` and `event_whenbroadcastreceived`. Each sprite has one sound, "pop". A variable value is `{"opcode":"data_variable","inputs":{"VARIABLE":"<name>"}}`.
- SCRATCHJR: each block takes at most one argument in `VALUE`, as its `inputs` entry in `blocks` says (blocks with no input take none). `repeat` takes `VALUE` (times) and `SUBSTACK` (list of blocks, nesting at most 3). `forward`/`back`/`up`/`down` move by grid squares; `right`/`left` only turn (12 = one full turn). Start blocks (`onflag`, `onclick`, `ontouch`, `onmessage`) only begin a script; end blocks (`endstack`, `forever`, `gotopage`) only end a top-level script, never inside `repeat`. Messages (`message`, `onmessage`) are colours: Orange, Red, Yellow, Green, Blue, Purple. Sounds (`playsnd`) are the sound file names listed in the data.
- Text inside the project (what sprites say) is in the course language and short.

Return only this JSON:
{"sprites":[{"name":"<sprite name>","scripts":[[{"opcode":"<opcode>","inputs":{"<INPUT>":<value>}}]]}]}
