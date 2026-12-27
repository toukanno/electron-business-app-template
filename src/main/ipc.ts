import { dialog, ipcMain, type BrowserWindow } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { LedgerDatabase } from "./database";
import type { AppSettings, ExportResult, ImportResult, LedgerEntryInput, LedgerFilters } from "../shared/types";

function toCsvCell(value: string | number): string {
  return `"${String(value ?? "").replaceAll("\"", "\"\"")}"`;
}

function escapeXml(value: string | number): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function toEntryRows(database: LedgerDatabase, filters: LedgerFilters): (string | number)[][] {
  const entries = database.listEntries(filters);
  return entries.map((entry) => [
    entry.voucherNumber,
    entry.entryDate,
    entry.department,
    entry.accountTitle,
    entry.entryType === "income" ? "収入" : "支出",
    entry.counterparty,
    entry.description,
    entry.amount,
    entry.taxAmount,
    entry.notes
  ]);
}

function parseEntryType(value: unknown): LedgerEntryInput["entryType"] {
  return String(value ?? "").trim() === "収入" || String(value ?? "").trim() === "income" ? "income" : "expense";
}

const IMPORT_COLUMNS = ["伝票番号", "日付", "部門", "勘定科目", "区分", "取引先", "摘要", "金額", "税額", "備考"];
// 画面で1行入力になっている項目（伝票番号〜摘要）の数。改行を含められるのは備考だけ
const SINGLE_LINE_COLUMN_COUNT = 7;

/**
 * 金額・税額を数値にする。空欄は 0、数値として読めない値は null（0 に置き換えると誤った金額が黙って保存されるため）。
 * 全角の数字・記号、先頭の ¥、末尾の 円、3桁区切りのカンマは表記の違いとして受け付ける。
 */
export function parseAmount(value: string): number | null {
  const normalized = value
    .replace(/[\uFF01-\uFF5E]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replaceAll("\uFFE5", "\u00A5")
    .trim();
  if (normalized === "") {
    return 0;
  }
  const digits = normalized.replace(/^\u00A5\s*/, "").replace(/\s*円$/, "");
  if (!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(digits)) {
    return null;
  }
  const parsed = Number(digits.replaceAll(",", ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function mapImportValues(values: string[]): LedgerEntryInput {
  return {
    entryDate: (values[1] ?? "").trim(),
    voucherNumber: (values[0] ?? "").trim(),
    department: (values[2] ?? "").trim(),
    accountTitle: (values[3] ?? "").trim(),
    entryType: parseEntryType(values[4] ?? ""),
    counterparty: (values[5] ?? "").trim(),
    description: (values[6] ?? "").trim(),
    amount: parseAmount(values[7] ?? "") ?? Number.NaN,
    taxAmount: parseAmount(values[8] ?? "") ?? Number.NaN,
    notes: (values[9] ?? "").trim()
  };
}

function validateEntry(entry: LedgerEntryInput): string | null {
  if (!entry.entryDate || !entry.voucherNumber || !entry.department || !entry.accountTitle || !entry.counterparty || !entry.description) {
    return "必須項目に空欄があります";
  }
  return null;
}

/** 列がずれた行や、引用符の閉じ忘れで次の行とつながった行を見つける。問題がなければ null */
function validateImportValues(values: string[]): string | null {
  if (values.slice(IMPORT_COLUMNS.length).some((value) => value.trim() !== "")) {
    return `列が${IMPORT_COLUMNS.length}列より多くあります。カンマを含むセルは全体を引用符（"）で囲んでください`;
  }
  const multiLineColumn = values.slice(0, SINGLE_LINE_COLUMN_COUNT).findIndex((value) => /[\r\n]/.test(value.trim()));
  if (multiLineColumn >= 0) {
    return `${IMPORT_COLUMNS[multiLineColumn]}に改行が含まれています。引用符（"）の閉じ忘れで次の行とつながっている可能性があります`;
  }
  return null;
}

function validateAmounts(values: string[], entry: LedgerEntryInput): string | null {
  for (const [column, amount] of [[7, entry.amount], [8, entry.taxAmount]] as const) {
    if (Number.isNaN(amount)) {
      const shown = (values[column] ?? "").trim().replace(/\s+/g, " ");
      return `${IMPORT_COLUMNS[column]}「${shown.length > 20 ? `${shown.slice(0, 20)}…` : shown}」を数値として読み取れません`;
    }
    if (amount < 0) {
      return `${IMPORT_COLUMNS[column]}は0以上で入力してください`;
    }
  }
  return null;
}

function buildSpreadsheetXml(rows: (string | number)[][]): string {
  const xmlRows = rows
    .map(
      (row) =>
        `<Row>${row
          .map((cell, index) => {
            const type = index >= 7 && index <= 8 ? "Number" : "String";
            return `<Cell><Data ss:Type=\"${type}\">${escapeXml(cell)}</Data></Cell>`;
          })
          .join("")}</Row>`
    )
    .join("\n");

  return `<?xml version="1.0"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">\n  <Worksheet ss:Name="Ledger">\n    <Table>\n${xmlRows}\n    </Table>\n  </Worksheet>\n</Workbook>`;
}

function parseSpreadsheetXml(content: string): string[][] {
  const rows = [...content.matchAll(/<Row[^>]*>([\s\S]*?)<\/Row>/g)];
  return rows.map((rowMatch) => {
    const cells = [...rowMatch[1].matchAll(/<Data[^>]*>([\s\S]*?)<\/Data>/g)];
    return cells.map((cellMatch) =>
      cellMatch[1]
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'")
        .replaceAll("&amp;", "&")
        .trim()
    );
  });
}

/**
 * CSV を行とセルに分ける。引用符はセルの先頭（前の空白は無視）にあるときだけ囲みの開始とみなし、
 * セルの途中にある引用符はただの文字として残す。
 * 囲みが壊れていると後ろの行や金額を取り違えるため、部分的な結果は返さず例外にする。
 */
export function parseCsv(content: string): string[][] {
  const rows: string[][] = [];
  let cells: string[] = [];
  let current = "";
  let inQuotes = false;
  // 今のセルの囲みが閉じ終わっているか
  let quoteClosed = false;
  // エラー表示用の、ファイル上の行番号と囲みの開始行
  let line = 1;
  let quoteStartLine = 0;
  // 行に何か書かれていたか（空行を読み飛ばすため）
  let rowHasContent = false;

  const endCell = (): void => {
    cells.push(current.trim());
    current = "";
    quoteClosed = false;
  };

  const endRow = (): void => {
    if (rowHasContent) {
      endCell();
      rows.push(cells);
    }
    cells = [];
    rowHasContent = false;
  };

  for (let i = 0; i < content.length; i += 1) {
    const char = content[i]!;
    if (char === "\n") line += 1;

    if (inQuotes) {
      if (char !== '"') {
        // 引用符の中では改行もカンマもそのままセルの値になる
        current += char;
      } else if (content[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = false;
        quoteClosed = true;
      }
      continue;
    }

    if (char === ",") {
      endCell();
      rowHasContent = true;
    } else if (char === "\n") {
      endRow();
    } else if (char === "\r" && content[i + 1] === "\n") {
      // CRLF の CR は次の LF とまとめて行末として扱う
    } else if (quoteClosed) {
      // 閉じた後に文字が続くのは、閉じ忘れや "" にしていない引用符で囲みの範囲がずれているとき
      if (char.trim() !== "") {
        throw new Error(`CSVの${quoteStartLine}行目から始まる引用符（"）の囲みが正しくありません。セルの中の引用符は "" と書いてください`);
      }
    } else if (char === '"' && current.trim() === "") {
      inQuotes = true;
      quoteStartLine = line;
      current = "";
      rowHasContent = true;
    } else {
      current += char;
      rowHasContent = true;
    }
  }
  if (inQuotes) {
    throw new Error(`CSVの${quoteStartLine}行目から始まる引用符（"）が閉じられていません`);
  }
  endRow();

  return rows;
}

export function importRows(database: Pick<LedgerDatabase, "saveEntry">, rows: string[][]): { importedCount: number; errors: string[] } {
  let importedCount = 0;
  const errors: string[] = [];

  // 1行目は見出し
  rows.slice(1).forEach((row, index) => {
    const lineLabel = `${index + 2}行目`;
    const entry = mapImportValues(row);
    const validationError = validateImportValues(row) ?? validateEntry(entry) ?? validateAmounts(row, entry);
    if (validationError) {
      errors.push(`${lineLabel}: ${validationError}`);
      return;
    }
    try {
      database.saveEntry(entry);
      importedCount += 1;
    } catch (error) {
      // 1行の保存に失敗しても、残りの行の取込は続ける
      errors.push(`${lineLabel}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  return { importedCount, errors };
}

export function registerLedgerIpc(database: LedgerDatabase, window: BrowserWindow): void {
  ipcMain.handle("ledger:list", (_event, filters: LedgerFilters) => {
    try {
      return database.listEntries(filters);
    } catch (error) {
      console.error("ledger:list failed:", error);
      throw new Error(`データ取得に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ipcMain.handle("ledger:summary", (_event, filters: LedgerFilters) => {
    try {
      return database.getSummary(filters);
    } catch (error) {
      console.error("ledger:summary failed:", error);
      throw new Error(`集計に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ipcMain.handle("ledger:save", (_event, input: LedgerEntryInput) => {
    try {
      return database.saveEntry(input);
    } catch (error) {
      console.error("ledger:save failed:", error);
      throw new Error(`伝票の保存に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ipcMain.handle("ledger:delete", (_event, id: number) => {
    try {
      database.deleteEntry(id);
      return true;
    } catch (error) {
      console.error("ledger:delete failed:", error);
      throw new Error(`伝票の削除に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ipcMain.handle("settings:get", () => {
    try {
      return database.getSettings();
    } catch (error) {
      console.error("settings:get failed:", error);
      throw new Error(`設定の取得に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ipcMain.handle("settings:save", (_event, settings: AppSettings) => {
    try {
      return database.saveSettings(settings);
    } catch (error) {
      console.error("settings:save failed:", error);
      throw new Error(`設定の保存に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ipcMain.handle("ledger:seedDemoData", () => {
    try {
      database.seedDemoData();
      return true;
    } catch (error) {
      console.error("ledger:seedDemoData failed:", error);
      throw new Error(`サンプルデータの投入に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ipcMain.handle("ledger:exportCsv", async (_event, filters: LedgerFilters): Promise<ExportResult> => {
    try {
      const saveResult = await dialog.showSaveDialog(window, {
        defaultPath: "ledger-export.csv",
        filters: [{ name: "CSV", extensions: ["csv"] }]
      });

      if (saveResult.canceled || !saveResult.filePath) {
        return { canceled: true };
      }

      const header = ["伝票番号", "日付", "部門", "勘定科目", "区分", "取引先", "摘要", "金額", "税額", "備考"];
      const rows = toEntryRows(database, filters);
      const csv = [header, ...rows].map((row) => row.map(toCsvCell).join(",")).join("\n");
      await writeFile(saveResult.filePath, `\uFEFF${csv}`, "utf8");
      return { canceled: false, filePath: saveResult.filePath };
    } catch (error) {
      console.error("ledger:exportCsv failed:", error);
      throw new Error(`CSV出力に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ipcMain.handle("ledger:exportExcel", async (_event, filters: LedgerFilters): Promise<ExportResult> => {
    try {
      const saveResult = await dialog.showSaveDialog(window, {
        defaultPath: "ledger-export.xml",
        filters: [{ name: "Excel XML", extensions: ["xml"] }]
      });

      if (saveResult.canceled || !saveResult.filePath) {
        return { canceled: true };
      }

      const header = ["伝票番号", "日付", "部門", "勘定科目", "区分", "取引先", "摘要", "金額", "税額", "備考"];
      const rows = toEntryRows(database, filters);
      await writeFile(saveResult.filePath, buildSpreadsheetXml([header, ...rows]), "utf8");
      return { canceled: false, filePath: saveResult.filePath };
    } catch (error) {
      console.error("ledger:exportExcel failed:", error);
      throw new Error(`Excel出力に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ipcMain.handle("ledger:importExcel", async (): Promise<ImportResult> => {
    try {
      const openResult = await dialog.showOpenDialog(window, {
        properties: ["openFile"],
        filters: [{ name: "Excel/CSV", extensions: ["xml", "csv"] }]
      });

      if (openResult.canceled || openResult.filePaths.length === 0) {
        return { canceled: true };
      }

      const filePath = openResult.filePaths[0];
      if (!filePath) {
        return { canceled: true };
      }

      const content = await readFile(filePath, "utf8");
      const rows = filePath.toLowerCase().endsWith(".xml") ? parseSpreadsheetXml(content) : parseCsv(content.replace(/^\uFEFF/, ""));

      const { importedCount, errors } = importRows(database, rows);

      return { canceled: false, importedCount, errors };
    } catch (error) {
      console.error("ledger:importExcel failed:", error);
      throw new Error(`ファイル取込に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}
