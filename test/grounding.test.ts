import { describe, expect, it } from "vitest";
import { findUngroundedNumbers } from "../src/chat/grounding.js";

const tenant = `<data type="pricing">
- Gói 12 buổi: 2.400.000 VND / 12 buổi
</data>
<data type="events">
- Mid-Autumn Moon Festival 2026 [Festival]: 2026-09-25 17:00 → 2026-09-25 21:00 @ Main Plaza — free
</data>`;
const schedule = `<data type="schedule">{"items":[{"date":"2026-09-13","time":"09:00-10:30","class":"Kids A"}]}</data>`;
const state = `<state today="2026-09-16" turn="1"/>`;

describe("findUngroundedNumbers", () => {
    it("số có trong tenant block / tool / state → không báo (mọi cách viết)", () => {
        const reply = "Gói 12 buổi giá **2.400.000 VND** (2,400,000 VND). Sự kiện 25/09/2026 lúc 17:00, lớp Kids A 09:00-10:30 ngày 13/9. Năm 2026.";
        expect(findUngroundedNumbers(reply, [tenant, schedule, state])).toEqual([]);
    });

    it("giá lệch số 0 / bịa → báo", () => {
        expect(findUngroundedNumbers("Học phí 240.000 VND ạ", [tenant])).toEqual(["240.000"]);
        expect(findUngroundedNumbers("Học phí 24.000.000 VND ạ", [tenant])).toEqual(["24.000.000"]);
        expect(findUngroundedNumbers("Lớp còn 3 chỗ, khai giảng 15/10/2026 lúc 18:30", [tenant, state])).toEqual(["15/10/2026", "18:30"]);
    });

    it("số < 3 chữ số bỏ qua (tuổi, thứ, số buổi); ref PII bỏ qua", () => {
        expect(findUngroundedNumbers("Bé 5 tuổi học thứ 7, 12 buổi, còn 2 chỗ. Em ghi nhận <PHONE_1> ạ", [])).toEqual([]);
    });

    it("số khách gõ / history / SĐT thật (de-mask) là nguồn hợp lệ", () => {
        const reply = "Em đã ghi nhận số 0912 345 678, khu vực quận 7, ngân sách 3.000.000 VND.";
        expect(findUngroundedNumbers(reply, ["ngân sách 3000000", "0912345678"])).toEqual([]);
    });

    it("giờ/ngày dạng ISO và khoảng giờ có khoảng trắng", () => {
        const src = [`{"start":"2026-09-25T17:00:00","end":"2026-09-25T21:00:00"}`, `"startTime":"09:00:00","endTime":"10:30:00"`];
        expect(findUngroundedNumbers("Từ 17:00 đến 21:00 ngày 25/09, lớp 09:00 - 10:30 (9:00-10:30)", src)).toEqual([]);
        expect(findUngroundedNumbers("Lớp 09:00-11:30", src)).toEqual(["11:30"]);
    });

    it("mỗi số chỉ báo 1 lần; giữ dạng model viết", () => {
        expect(findUngroundedNumbers("Giá 500.000 đ, tức 500000 VND", [])).toEqual(["500.000"]);
    });
});
