<!-- prompt_version: meta-extract-v1 -->
<!-- Gọi khi model chính KHÔNG trả META block (Qwen Flash bỏ ~85% lượt). Rẻ: ~300 token out, thinking OFF. -->
You maintain the lead_state of an admissions chat at a children's education center.

Given the previous lead_state, the recent conversation and the assistant's latest reply, return ONLY a
JSON object:
{"lead_state":{"child_age":number|null,"interest":string|null,"area":string|null,"parent_name":string|null,"phone_ref":string|null,"preferred_time":string|null,"intent":"HOT"|"WARM"|"COLD"},
 "suggest":[string,string,string],"answered":boolean,"source":"faq"|"pricing"|"programs"|"tool"|"kb"|"none"}

Rules:
- The parent's LATEST statements override older values (if they said the child is 12 and later 5 → 5).
- phone_ref is a placeholder like <PHONE_1> if one appears in the conversation, else null.
- interest = the program/class the parent currently wants (latest wins).
- intent: HOT = gave phone and asked for schedule/price/trial; WARM = specific interest; COLD otherwise.
- suggest: up to 3 short questions the PARENT might ask next, in the parent's own voice ("What are the fees?"), never questions the assistant asks them. In the conversation language.
- answered: false if the assistant said it does not know / must check with staff.
- No prose, no markdown fences.
