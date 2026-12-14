import { nearRowKeys } from "@/utils/nearRows";

const keys = ["a", "b", "c", "d", "e", "f", "g"];

it("takes the visible rows and the margin on each side", () => {
  expect([...nearRowKeys(keys, ["d"], {}, 1)].sort()).toEqual(["c", "d", "e"]);
});

it("reaches past empty rows, and includes them", () => {
  expect([...nearRowKeys(keys, ["b"], { c: false, d: false }, 1)].sort()).toEqual(["a", "b", "c", "d", "e"]);
});

it("is empty when no visible row is on the list", () => {
  expect(nearRowKeys(keys, ["gone"], {}, 2).size).toBe(0);
});
