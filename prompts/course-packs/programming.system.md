prompt_version: course-programming-v1

## Programming course
- The input data provides the selected tool, its facts, and `allowed_concepts` with exact ids and printed names in Vietnamese and English. Use only those ids; never invent, rename, or mix concepts from another tool.
- In learner-facing text, use the exact printed block name for the selected language. Never show a raw opcode. `uses`, `new_concepts`, rubrics and block diagrams use ids from `allowed_concepts`.
- Return the requested JSON shape only. Plan lesson counts exactly as requested; each lesson introduces 1-2 new concepts, or one for learners aged 7 or younger. Keep concepts cumulative and do not introduce a concept twice.
- Every step that names a block has an `image_id` for a `blocks` image in that lesson. Images contain no text. A `blocks` image uses `{ "id": string, "kind": "blocks", "caption": string, "source": { "dsl": { "scripts": [[{ "opcode": id, "inputs": { "NAME": number | short menu token } }]] } } }`; scripts list blocks top-to-bottom. Inputs are numbers or short values, never sentences. Reporter blocks are nested objects; blocks inside a C-shaped block are arrays under `SUBSTACK` (and `SUBSTACK2` for an else part). The diagram must match its step exactly.
- `uses` lists every concept needed by an exercise, including concepts named in its options. Stage-tool rubrics separate hat blocks into `requiredEvents`; ScratchJr rubrics put all required block ids in `requiredOpcodes`. Keep every rubric concept within those taught by the lesson or earlier.
- Write brief, concrete explanations suitable for the specified age. Do not promise functionality absent from the selected tool facts.
