import { act, render } from "@testing-library/react";
import { api } from "@/lib/api";
import { toast } from "sonner";
import { TechWatchNotifier } from "../TechWatchNotifier";

vi.mock("@/lib/api", () => ({
  api: { tools: { get: vi.fn() } },
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    warning: vi.fn(),
  }),
}));

describe("TechWatchNotifier", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("notifies about the first alert after an initially empty response", async () => {
    vi.mocked(api.tools.get)
      .mockResolvedValueOnce({ alerts: [] })
      .mockResolvedValueOnce({ alerts: [{ id: "alert-1", level: "high", msg: "新卖点" }] });

    render(<TechWatchNotifier />);
    await act(async () => { await Promise.resolve(); });
    expect(api.tools.get).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });

    expect(toast.error).toHaveBeenCalledWith("新卖点", { description: undefined });
    expect(localStorage.getItem("tech-watch-last-id")).toBe("alert-1");
  });
});
