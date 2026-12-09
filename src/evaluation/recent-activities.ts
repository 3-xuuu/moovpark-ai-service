/**
 * Bài vừa sinh cho cùng một đề. Một lần "Tạo bằng AI" ở Studio là BE gọi /activities/generate nhiều lượt độc lập, lần lượt,
 * cùng input (web prod 08/12: 2 câu "$28 + 5$" trong 1 job 5 bài) → nhớ vài phút để lượt sau viết câu khác.
 * shortcut: RAM của 1 tiến trình; chạy nhiều bản ai-service sau load balancer thì chuyển sang Redis/DB.
 */
export interface RecentActivity {
    /** Tóm tắt phần học sinh đọc, đưa vào prompt lượt sau. */
    summary: string;
    /** Câu hỏi chính (MCQ, NUMERIC, FILL_BLANK) để bắt câu lặp; null với loại khác. */
    question: string | null;
}

const TTL_MS = 10 * 60_000;
const PER_KEY = 10;
const MAX_KEYS = 500;
const store = new Map<string, { at: number; items: RecentActivity[] }>();

export function recentActivities(key: string, now = Date.now()): RecentActivity[] {
    const entry = store.get(key);
    if (entry && now - entry.at <= TTL_MS) return entry.items;
    store.delete(key);
    return [];
}

export function rememberActivity(key: string, item: RecentActivity, now = Date.now()): void {
    const items = [...recentActivities(key, now), item].slice(-PER_KEY);
    // Map giữ thứ tự chèn: xoá rồi chèn lại để đề vừa dùng đứng cuối, đề lâu nhất bị bỏ trước.
    store.delete(key);
    store.set(key, { at: now, items });
    while (store.size > MAX_KEYS) store.delete(store.keys().next().value as string);
}

export function clearRecentActivities(): void {
    store.clear();
}

/** Đề đang nhớ (cũ trước), cho đường kiểm tạm /api/moov-app/debug/recent-keys. */
export function recentEntries(now = Date.now()): { key: string; ageSeconds: number; items: number }[] {
    return [...store].filter(([, e]) => now - e.at <= TTL_MS).map(([key, e]) => ({ key, ageSeconds: Math.round((now - e.at) / 1000), items: e.items.length }));
}
