import { describe, expect, it } from "vitest";
import { importRows, parseAmount, parseCsv } from "../src/main/ipc";

describe("parseCsv", () => {
  it("parses simple CSV rows", () => {
    const result = parseCsv("a,b,c\n1,2,3");
    expect(result).toEqual([["a", "b", "c"], ["1", "2", "3"]]);
  });

  it("handles quoted fields with commas inside", () => {
    const result = parseCsv('"田中, 次郎",100,"東京都, 千代田区"');
    expect(result).toEqual([["田中, 次郎", "100", "東京都, 千代田区"]]);
  });

  it("handles escaped double quotes inside quoted fields", () => {
    const result = parseCsv('"say ""hello""",value');
    expect(result).toEqual([['say "hello"', "value"]]);
  });

  it("handles empty fields", () => {
    const result = parseCsv("a,,c");
    expect(result).toEqual([["a", "", "c"]]);
  });

  it("skips empty lines", () => {
    const result = parseCsv("a,b\n\nc,d\n");
    expect(result).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("handles CRLF line endings", () => {
    const result = parseCsv("a,b\r\nc,d");
    expect(result).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("roundtrips with toCsvCell-style quoting", () => {
    // Simulates what toCsvCell produces: all values wrapped in quotes, internal quotes doubled
    const csv = '"V001","2026-04-01","管理部","設備費","支出","田中, 次郎","保守 ""契約""","128000","12800","備考"';
    const result = parseCsv(csv);
    expect(result).toEqual([
      ["V001", "2026-04-01", "管理部", "設備費", "支出", "田中, 次郎", '保守 "契約"', "128000", "12800", "備考"]
    ]);
  });

  it("keeps line breaks inside quoted fields", () => {
    const result = parseCsv('"V001","1行目\n2行目","x"\r\n"V002","a\r\nb","y"\n');
    expect(result).toEqual([
      ["V001", "1行目\n2行目", "x"],
      ["V002", "a\r\nb", "y"]
    ]);
  });

  it("keeps a row that only has empty quoted cells", () => {
    expect(parseCsv('a,b\n"",""\nc,d')).toEqual([["a", "b"], ["", ""], ["c", "d"]]);
  });

  it("handles a trailing comma and a missing final newline", () => {
    expect(parseCsv("a,b,\nc,d,")).toEqual([["a", "b", ""], ["c", "d", ""]]);
  });

  it("returns no rows for empty content", () => {
    expect(parseCsv("")).toEqual([]);
    expect(parseCsv("\r\n\n")).toEqual([]);
  });

  it("treats a quote in the middle of a cell as a plain character", () => {
    expect(parseCsv('V001,5" pipe,1200\nV002,a "b" c,300\nV003,x"",400')).toEqual([
      ["V001", '5" pipe', "1200"],
      ["V002", 'a "b" c', "300"],
      ["V003", 'x""', "400"]
    ]);
  });

  it("allows whitespace around a quoted cell", () => {
    expect(parseCsv('a, "b, c" ,d\n\t"e\nf"\t,"" ,g')).toEqual([["a", "b, c", "d"], ["e\nf", "", "g"]]);
  });

  it("handles escaped quotes at the edges of a quoted cell", () => {
    expect(parseCsv('"""a""","""","b"""\r\n"c",d,e')).toEqual([['"a"', '"', 'b"'], ["c", "d", "e"]]);
  });

  it("keeps stray quotes within their row in CRLF files", () => {
    expect(parseCsv('a,5"\r\n"b",c\r\n')).toEqual([["a", '5"'], ["b", "c"]]);
  });

  it("recognizes a quoted first cell after a BOM", () => {
    expect(parseCsv('\uFEFF"a, b",c')).toEqual([["a, b", "c"]]);
  });

  it("throws with the starting line when a quoted cell is never closed", () => {
    expect(() => parseCsv('a,b\r\n"x\r\ny",1\r\n"c,2\r\nd,3\r\n')).toThrow("CSVの4行目から始まる引用符（\"）が閉じられていません");
    expect(() => parseCsv('a,"')).toThrow("閉じられていません");
  });

  it("throws when an unclosed cell runs into the opening quote of a later cell", () => {
    // 2行目の閉じ忘れが3行目の引用符で閉じてしまい、行が黙って消えるケース
    expect(() => parseCsv('a,b\nV001,"重要,100\nV002,"通常",200')).toThrow("CSVの2行目から始まる引用符（\"）の囲みが正しくありません");
    expect(() => parseCsv('V001,"5" pipe, big",100')).toThrow("囲みが正しくありません");
  });
});

describe("importRows", () => {
  const header = ["伝票番号", "日付", "部門", "勘定科目", "区分", "取引先", "摘要", "金額", "税額", "備考"];
  const row = (voucher: string, type = "支出"): string[] => [voucher, "2026-04-01", "管理部", "設備費", type, "取引先A", "摘要", "1,200", "120", "メモ"];

  it("maps rows to entries and skips the header", () => {
    const saved: unknown[] = [];
    const result = importRows({ saveEntry: (entry) => { saved.push(entry); return entry as never; } }, [header, row("V001"), row("V002", "収入")]);

    expect(result).toEqual({ importedCount: 2, errors: [] });
    expect(saved[0]).toMatchObject({ voucherNumber: "V001", entryDate: "2026-04-01", entryType: "expense", amount: 1200, taxAmount: 120, notes: "メモ" });
    expect(saved[1]).toMatchObject({ voucherNumber: "V002", entryType: "income" });
  });

  it("reports rows with missing required fields and keeps going", () => {
    const saved: unknown[] = [];
    const broken = row("V002");
    broken[2] = "";
    const result = importRows({ saveEntry: (entry) => { saved.push(entry); return entry as never; } }, [header, row("V001"), broken, row("V003")]);

    expect(result.importedCount).toBe(2);
    expect(result.errors).toEqual(["3行目: 必須項目に空欄があります"]);
    expect(saved).toHaveLength(2);
  });

  it("continues importing when saving one row fails", () => {
    const result = importRows(
      {
        saveEntry: (entry) => {
          if (entry.voucherNumber === "V002") throw new Error("UNIQUE constraint failed");
          return entry as never;
        }
      },
      [header, row("V001"), row("V002"), row("V003")]
    );

    expect(result.importedCount).toBe(2);
    expect(result.errors).toEqual(["3行目: UNIQUE constraint failed"]);
  });
});

describe("parseAmount", () => {
  it.each([
    ["1200", 1200], ["1,200", 1200], ["1,234,567", 1234567], ["1200円", 1200], ["1,200 円", 1200],
    ["¥1,200", 1200], ["￥１，２００", 1200], ["１２００円", 1200], ["12.5", 12.5], ["0", 0], ["1e+21", 1e21], ["", 0], ["  ", 0]
  ])("reads %j as %d", (value, expected) => {
    expect(parseAmount(value)).toBe(expected);
  });

  it.each(['B"', "abc", "千二百", "1200円税込", "1,2", "12 00", "10²", "0x10", "Infinity", "1e999", "円", "¥", "-"])("rejects %j instead of returning 0", (value) => {
    expect(parseAmount(value)).toBeNull();
  });
});
