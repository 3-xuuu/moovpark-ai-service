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
    /** Đáp số (MCQ có đáp án đúng là một số, NUMERIC) để bắt đáp số lặp; null khi không phải số. */
    answer: number | null;
}

const TTL_MS = 10 * 60_000;
// moov-app cho 1 bài học tới 30 bài tập (content.max_activities_per_lesson): kiểm trùng bằng code trên cả 30, prompt chỉ nhận 10 tóm tắt mới nhất.
const PER_KEY = 30;
export const PROMPT_RECENT = 10;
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
