/** Khối mũ Scratch 3 là lựa chọn ngữ nghĩa, không suy ra từ nhãn dịch; scripts/sync-blocks.ts bắt buộc snapshot có nhãn cho cả 7 khối. */
export const STAGE_EVENTS = [
    "event_whenflagclicked", "event_whenkeypressed", "event_whenthisspriteclicked", "event_whenbroadcastreceived",
    "event_whenbackdropswitchesto", "event_whentouchingobject", "control_start_as_clone",
] as const;
