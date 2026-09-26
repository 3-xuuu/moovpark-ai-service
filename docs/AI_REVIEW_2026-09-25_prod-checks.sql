-- Kiểm tra trên PROD cho review AI 2026-09-25 (docs/AI_REVIEW_2026-09-25.md). CHỈ ĐỌC.
-- Chạy trên VPS (session bị ép read-only, không ghi được gì):
--   docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' moovpark-ai-db \
--     psql -X -U moovpark_ai -d moovpark-ai < AI_REVIEW_2026-09-25_prod-checks.sql
-- (đổi -U/-d nếu .env prod đặt AI_DB_USER/AI_DB_NAME khác mặc định). Kết quả chỉ là số đếm/gom nhóm,
-- không in nội dung tin nhắn của khách. Q5 có thể hiện tên gọi các bé phụ huynh đã gõ.
\pset footer off

\echo '== Q1 (P0-1) luot bi Stop giua chung (usage = 0), 30 ngay'
SELECT count(*) FILTER (WHERE m.content = '')  AS stop_som_bong_bong_rong,
       count(*) FILTER (WHERE m.content <> '') AS stop_giua_chung,
       (SELECT count(*) FROM messages a JOIN chats ca ON ca.id = a.chat_id
         WHERE ca.mode = 'live' AND a.role = 'assistant' AND a.created_at > now() - interval '30 days') AS tong_luot
FROM messages m JOIN chats c ON c.id = m.chat_id
WHERE c.mode = 'live' AND m.role = 'assistant' AND m.tokens_in = 0
  AND m.created_at > now() - interval '30 days';

\echo '== Q2 (P0-1) so credit da tinh cho cac luot Stop giua chung'
SELECT e.credits, count(*) AS so_luot
FROM messages m
JOIN chats c ON c.id = m.chat_id AND c.mode = 'live'
JOIN LATERAL (
    SELECT credits FROM ai_credit_events e
    WHERE e.chat_id = m.chat_id AND e.purpose = 'chat' AND e.credits > 0
      AND e.created_at >= m.created_at AND e.created_at < m.created_at + interval '10 seconds'
    ORDER BY e.created_at LIMIT 1
) e ON true
WHERE m.role = 'assistant' AND m.tokens_in = 0 AND m.content <> ''
  AND m.created_at > now() - interval '30 days'
GROUP BY e.credits ORDER BY e.credits;

\echo '== Q3 (migration 0009) so dong PII / feedback mo coi se bi xoa khi deploy'
SELECT (SELECT count(*) FROM pii_vault v WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id = v.chat_id))      AS vault_mo_coi,
       (SELECT count(*) FROM chat_feedback f WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id = f.chat_id)) AS feedback_mo_coi;

\echo '== Q4 (P0-3) tin nhan bot co ref SDT/email khong co trong vault (hotline bi mask sai)'
SELECT count(DISTINCT m.id) AS so_tin, count(DISTINCT m.chat_id) AS so_chat
FROM messages m
CROSS JOIN LATERAL regexp_matches(m.content, '(<(?:PHONE|EMAIL)_[0-9]+>)', 'g') AS r(x)
WHERE m.role = 'assistant'
  AND NOT EXISTS (SELECT 1 FROM pii_vault v WHERE v.chat_id = m.chat_id AND v.ref = r.x[1]);

\echo '== Q5 (P0-2) cau "khong tim thay be ..." da tra cho phu huynh, gom theo "ten" bi bat'
SELECT substring(content from 'không tìm thấy bé ([^ ]+)') AS ten_bi_bat, count(*) AS so_lan
FROM messages
WHERE role = 'assistant' AND content LIKE 'Dạ em không tìm thấy bé %'
GROUP BY 1 ORDER BY 2 DESC LIMIT 30;

\echo '== Q6 (P0-5) lead da tao: intent va lead_state mat danh sach con'
SELECT lead_state->>'intent' AS intent,
       count(*) AS so_chat,
       count(*) FILTER (WHERE lead_state->'children' = '[]'::jsonb) AS children_rong
FROM chats
WHERE mode = 'live' AND lead_id IS NOT NULL
GROUP BY 1 ORDER BY 2 DESC;

\echo '== Q7 (P1-5) tu khoa da kich hoat chuyen nhan vien'
SELECT t->>'args' AS tu_khoa, count(*) AS so_lan
FROM messages m CROSS JOIN LATERAL jsonb_array_elements(m.tool_calls) t
WHERE m.role = 'assistant' AND jsonb_typeof(m.tool_calls) = 'array' AND t->>'name' = 'request_handoff(keyword)'
GROUP BY 1 ORDER BY 2 DESC;

\echo '== Q8 (P0-8 / P1-1) phan bo ngon ngu chat that'
SELECT lang, count(*) AS so_chat FROM chats WHERE mode = 'live' GROUP BY lang ORDER BY 2 DESC;

\echo '== Q9 (P1-4) ngay ban nhat cua tung trung tam (de chinh WS_MSG_PER_DAY_PER_IP_TENANT)'
SELECT c.partner_id, (m.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS ngay,
       count(*) AS tin_khach, count(DISTINCT c.customer_id) AS so_khach
FROM messages m JOIN chats c ON c.id = m.chat_id
WHERE c.mode = 'live' AND m.role = 'user' AND m.created_at > now() - interval '30 days'
GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 15;
