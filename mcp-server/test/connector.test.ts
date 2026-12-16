import { describe, expect, it } from "vitest";
import { isClosedPort } from "../src/connector.js";

describe("isClosedPort", () => {
  it("is true when nothing listens on the port", () => {
    expect(isClosedPort("cannot connect to 192.168.219.105:34863: 대상 컴퓨터에서 연결을 거부했으므로 연결하지 못했습니다. (10061)")).toBe(true);
    expect(isClosedPort("cannot connect to 10.0.0.2:5555: Connection refused")).toBe(true);
    expect(isClosedPort("adb connect 192.168.219.106:38187 timed out after 3000 ms")).toBe(true);
  });

  it("is false when adbd answers but rejects this PC", () => {
    expect(isClosedPort("failed to connect to 192.168.219.105:38171")).toBe(false);
    expect(isClosedPort("failed to authenticate to 192.168.219.105:38171")).toBe(false);
  });
});
