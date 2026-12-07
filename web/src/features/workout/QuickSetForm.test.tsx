import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import { renderWithQueryClient } from "../../test/render";
import { server } from "../../test/server";
import { QuickSetForm } from "./QuickSetForm";
import { readDraft, saveDraft } from "./workoutRecoveryStore";
import type { WorkoutExercise, WorkoutSet, WorkoutSetInput } from "../../api/types";

const exercise: WorkoutExercise = { id: 71, exerciseId: 1, exerciseName: "卧推", sequence: 1, sets: [] };
const previous: WorkoutSet = { id: 5, setNumber: 1, weightKg: 60, reps: 10,
  rpe: 9, isWarmup: false, isFailure: true };
function mockHistory(sets: WorkoutSet[]) {
  server.use(http.get("/api/v1/workouts/7/exercises/71/previous-sets", () =>
    HttpResponse.json({ code: 0, data: sets })));
}

describe("QuickSetForm", () => {
  it("prefills without writing and advances by working group, excluding warmups", async () => {
    mockHistory([previous, { ...previous, id: 6, setNumber: 2, reps: 8 }]);
    const save = vi.fn().mockResolvedValue(undefined);
    const { rerender } = renderWithQueryClient(<QuickSetForm workoutId={7} exercise={exercise} busy={false} onSave={save} />);
    await screen.findByText(/沿用上次第 1/);
    expect(screen.getByLabelText("重量 kg")).toHaveValue(60);
    expect(save).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "完成一组" }));
    expect(save).toHaveBeenCalledWith({ weightKg: 60, reps: 10, isWarmup: false, isFailure: false }, expect.any(String));
    rerender(<QuickSetForm workoutId={7} exercise={{ ...exercise, sets: [
      { ...previous, isWarmup: true }, previous,
    ] }} busy={false} onSave={save} />);
    expect(screen.getByLabelText("次数")).toHaveValue(8);
    expect(screen.getByLabelText("RPE")).toHaveValue(null);
  });

  it("keeps edits and reuses the idempotency key after failure", async () => {
    mockHistory([previous]);
    const save = vi.fn().mockRejectedValueOnce(new Error("保存失败")).mockResolvedValue(undefined);
    renderWithQueryClient(<QuickSetForm workoutId={7} exercise={exercise} busy={false} onSave={save} />);
    await screen.findByText(/沿用上次第 1/);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("重量 kg"));
    await user.type(screen.getByLabelText("重量 kg"), "62.5");
    await user.click(screen.getByRole("button", { name: "完成一组" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("保存失败");
    expect(screen.getByLabelText("重量 kg")).toHaveValue(62.5);
    await user.click(screen.getByRole("button", { name: "完成一组" }));
    expect(save.mock.calls[0]).toEqual(save.mock.calls[1]);
  });

  it("stores shortcut edits as a draft without submitting and clamps reductions at zero", async () => {
    sessionStorage.setItem("fitpilot_access", "header.eyJzdWIiOiI5OSJ9.signature");
    mockHistory([{ ...previous, weightKg: 1.25 }]);
    const save = vi.fn().mockResolvedValue(undefined);
    const form = <QuickSetForm workoutId={7} exercise={exercise} busy={false} onSave={save} />;
    const view = renderWithQueryClient(form);
    await screen.findByText(/沿用上次第 1/);
    await userEvent.click(screen.getByRole("button", { name: "减重 2.5 kg" }));
    expect(screen.getByLabelText("重量 kg")).toHaveValue(0);
    expect(screen.getByRole("button", { name: "减重 2.5 kg" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "加重 2.5 kg" }));
    expect(save).not.toHaveBeenCalled();
    view.unmount();

    renderWithQueryClient(form);
    expect(screen.getByLabelText("重量 kg")).toHaveValue(2.5);
    expect(screen.getByLabelText("次数")).toHaveValue(10);
    await userEvent.click(screen.getByRole("button", { name: /完成一组|记录一组/ }));
    expect(save).toHaveBeenCalledWith({ weightKg: 2.5, reps: 10, isWarmup: false, isFailure: false }, expect.any(String));
  });

  it("supports manual zero-weight sets without manufacturing RPE and blocks duplicate clicks", async () => {
    mockHistory([]);
    let resolve!: () => void;
    const save = vi.fn<(payload: WorkoutSetInput, key: string) => Promise<void>>(() => new Promise<void>((done) => { resolve = done; }));
    renderWithQueryClient(<QuickSetForm workoutId={7} exercise={exercise} busy={false} onSave={save} />);
    await screen.findByText(/暂无上次/);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("重量 kg"), "0");
    await user.type(screen.getByLabelText("次数"), "12");
    await user.dblClick(screen.getByRole("button", { name: "记录一组" }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toEqual({ weightKg: 0, reps: 12, isWarmup: false, isFailure: false });
    resolve();
    await waitFor(() => expect(screen.getByRole("button", { name: "记录一组" })).toBeEnabled());
  });

  it("restores a warmup draft, then offers the first working set after saving it", async () => {
    sessionStorage.setItem("fitpilot_access", "header.eyJzdWIiOiI5OSJ9.signature");
    mockHistory([previous]);
    const save = vi.fn().mockResolvedValue(undefined);
    const form = <QuickSetForm workoutId={7} exercise={exercise} busy={false} onSave={save} />;
    const user = userEvent.setup();
    const view = renderWithQueryClient(form);
    await screen.findByText(/沿用上次第 1/);
    await user.click(screen.getByRole("checkbox", { name: "热身组" }));
    await user.clear(screen.getByLabelText("重量 kg"));
    await user.type(screen.getByLabelText("重量 kg"), "20");
    expect(save).not.toHaveBeenCalled();
    view.unmount();

    const restored = renderWithQueryClient(form);
    expect(screen.getByRole("checkbox", { name: "热身组" })).toBeChecked();
    expect(screen.getByLabelText("重量 kg")).toHaveValue(20);
    await user.click(screen.getByRole("button", { name: "记录热身组" }));
    expect(save).toHaveBeenCalledWith({ weightKg: 20, reps: 10, isWarmup: true, isFailure: false }, expect.any(String));
    restored.rerender(<QuickSetForm workoutId={7} exercise={{ ...exercise, sets: [
      { ...previous, isWarmup: true, weightKg: 20 },
    ] }} busy={false} onSave={save} />);
    await screen.findByText(/沿用上次第 1/);
    expect(screen.getByRole("checkbox", { name: "热身组" })).not.toBeChecked();
    expect(screen.getByLabelText("重量 kg")).toHaveValue(60);
    expect(screen.getByRole("status", { name: "卧推 记组状态" })).toHaveTextContent("热身 · 20 kg");
  });

  it("keeps a newer draft from another tab until the user reviews and clears it", async () => {
    sessionStorage.setItem("fitpilot_access", "header.eyJzdWIiOiI5OSJ9.signature");
    mockHistory([previous]);
    const olderDraft = { id: crypto.randomUUID(), weight: "40", reps: "8", rpe: "" };
    saveDraft("99", 7, 71, olderDraft);
    const save = vi.fn();
    renderWithQueryClient(<QuickSetForm workoutId={7} exercise={exercise} busy={false} onSave={save} />);
    await screen.findByText(/沿用上次第 1/);
    expect(screen.getByLabelText("重量 kg")).toHaveValue(40);

    const newerDraft = { ...olderDraft, id: crypto.randomUUID(), weight: "45" };
    saveDraft("99", 7, 71, newerDraft);
    const discard = screen.getByRole("button", { name: "清除本组草稿" });
    await userEvent.click(discard);
    expect(await screen.findByRole("alert")).toHaveTextContent("本机有较新的本组草稿");
    expect(readDraft("99", 7, 71)).toEqual(newerDraft);
    expect(screen.getByLabelText("重量 kg")).toHaveValue(45);

    await userEvent.click(discard);
    expect(readDraft("99", 7, 71)).toBeNull();
    expect(screen.getByLabelText("重量 kg")).toHaveValue(60);
    expect(save).not.toHaveBeenCalled();
  });

  it("clears the last saved draft after a subsequent edit fails to persist", async () => {
    sessionStorage.setItem("fitpilot_access", "header.eyJzdWIiOiI5OSJ9.signature");
    mockHistory([]);
    const saved = { id: crypto.randomUUID(), weight: "40", reps: "8", rpe: "", isWarmup: true };
    saveDraft("99", 7, 71, saved);
    renderWithQueryClient(<QuickSetForm workoutId={7} exercise={exercise} busy={false} onSave={vi.fn()} />);
    const weight = screen.getByLabelText("重量 kg");
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
    try {
      fireEvent.change(weight, { target: { value: "42.5" } });
      expect(await screen.findByRole("alert")).toHaveTextContent("本机保存失败");
      expect(readDraft("99", 7, 71)).toEqual(saved);
    } finally {
      write.mockRestore();
    }
    await userEvent.click(screen.getByRole("button", { name: "清除本组草稿" }));
    expect(readDraft("99", 7, 71)).toBeNull();
    expect(weight).toHaveValue(null);
    expect(screen.getByRole("region", { name: "卧推 快速记组" })).toHaveFocus();
    expect(screen.getByRole("checkbox", { name: "热身组" })).not.toBeChecked();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
