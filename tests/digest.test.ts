import { expect, test } from "bun:test";
import { decode, signature } from "../replay/digest";

test("strict byte and schema budget with no raw result included in errors", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  expect(() => decode(bytes("é".repeat(2049)))).toThrow("4096");
  expect(() => decode(bytes('{"private":"not-for-errors"}'))).toThrow(
    "invalid digest shape",
  );
  expect(() => decode(bytes("not-for-errors"))).toThrow("invalid digest JSON");
  expect(
    decode(bytes('{"findings":[],"truncated":false}\n')).findings,
  ).toHaveLength(0);
});
test("only ephemeral context normalizes; diagnostics preserve test path and assertion values", () => {
  const item = {
    kind: "test",
    location: "x.spec.ts",
    message: "expected 3, got 4 pid=123",
  };
  expect(signature(item)).toEqual(
    signature({
      ...item,
      location: "/home/runner/work/foo/foo/x.spec.ts",
      message: "expected 3, got 4 pid=345",
    }),
  );
  expect(signature(item)).not.toEqual(
    signature({ ...item, location: "y.spec.ts" }),
  );
  expect(signature(item)).not.toEqual(
    signature({ ...item, message: "expected 3, got 5 pid=123" }),
  );
});

test("esbuild missing-export identity uses exported module and symbol rather than importing site", () => {
  const a = {
    kind: "esbuild",
    location: "src/a.ts:1:2",
    message: 'No matching export in "shared.ts" for import "fn"',
  };
  expect(signature(a)).toEqual(signature({ ...a, location: "src/b.ts:3:4" }));
  expect(signature(a)).not.toEqual(
    signature({ ...a, message: a.message.replace("fn", "other") }),
  );
});
