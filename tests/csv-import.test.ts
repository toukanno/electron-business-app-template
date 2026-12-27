import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LedgerDatabase } from "../src/main/database";
import { registerLedgerIpc } from "../src/main/ipc";
import type { ImportResult, LedgerEntryInput } from "../src/shared/types";

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  filePath: ""
}));

vi.mock("electron", () => ({
  app: { getPath: () => "" },
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => electron.handlers.set(channel, handler) },
  dialog: {
    showSaveDialog: async () => ({ canceled: false, filePath: electron.filePath }),
    showOpenDialog: async () => ({ canceled: false, filePaths: [electron.filePath] })
  }
}));

const allEntries = { month: "", entryType: "", keyword: "" } as const;
const header = "伝票番号,日付,部門,勘定科目,区分,取引先,摘要,金額,税額,備考";

describe("CSV export and import", () => {
  let directory: string;
  let databases: LedgerDatabase[];

  function useDatabase(): LedgerDatabase {
    const database = new LedgerDatabase(":memory:");
    databases.push(database);
    registerLedgerIpc(database, {} as BrowserWindow);
    return database;
  }

  async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    return (await electron.handlers.get(channel)!({}, ...args)) as T;
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "ledger-csv-"));
    electron.filePath = join(directory, "ledger.csv");
    databases = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    databases.forEach((database) => database.close());
    await rm(directory, { recursive: true, force: true });
  });

  it("imports the file exported by the app without changing any value", async () => {
    const base = { entryDate: "2026-04-01", department: "管理部", accountTitle: "設備費", taxAmount: 10 };
    const inputs: LedgerEntryInput[] = [
      { ...base, voucherNumber: "V001", entryType: "expense", counterparty: "田中, 次郎", description: '5" pipe', amount: 1200, notes: "1行目\n2行目" },
      { ...base, voucherNumber: "V002", entryType: "income", counterparty: '"引用"', description: '"', amount: 300, notes: 'a\r\n"b", c' },
      { ...base, voucherNumber: "V003", entryType: "expense", counterparty: "取引先", description: "通常", amount: 400, notes: "" }
    ];
    const source = useDatabase();
    inputs.forEach((input) => source.saveEntry(input));
    await invoke("ledger:exportCsv", allEntries);
    expect((await readFile(electron.filePath, "utf8")).startsWith('\uFEFF"')).toBe(true);

    const target = useDatabase();
    const result = await invoke<ImportResult>("ledger:importExcel");

    expect(result).toEqual({ canceled: false, importedCount: 3, errors: [] });
    const imported = target.listEntries(allEntries).sort((a, b) => a.voucherNumber.localeCompare(b.voucherNumber));
    expect(imported).toHaveLength(3);
    inputs.forEach((input, index) => expect(imported[index]).toMatchObject(input));
  });

  it("imports every row and amount when a cell contains a stray quote", async () => {
    await writeFile(electron.filePath, [
      header,
      'V001,2026-04-01,管理部,設備費,支出,取引先,5" pipe,1200,120,',
      "V002,2026-04-01,管理部,設備費,支出,取引先,通常,300,30,",
      "V003,2026-04-01,管理部,設備費,支出,取引先,通常,400,40,"
    ].join("\r\n"));
    const database = useDatabase();

    expect(await invoke<ImportResult>("ledger:importExcel")).toEqual({ canceled: false, importedCount: 3, errors: [] });
    expect(database.listEntries(allEntries).map((entry) => entry.amount).sort((a, b) => a - b)).toEqual([300, 400, 1200]);
  });

  it("reports an unterminated quoted cell and imports nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await writeFile(electron.filePath, [
      header,
      "V001,2026-04-01,管理部,設備費,支出,取引先,通常,1200,120,",
      'V002,2026-04-01,管理部,設備費,支出,取引先,"閉じ忘れ,300,30,',
      "V003,2026-04-01,管理部,設備費,支出,取引先,通常,400,40,"
    ].join("\n"));
    const database = useDatabase();

    await expect(invoke("ledger:importExcel")).rejects.toThrow("ファイル取込に失敗しました: CSVの3行目から始まる引用符（\"）が閉じられていません");
    expect(database.listEntries(allEntries)).toHaveLength(0);
  });
});
