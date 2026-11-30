package processing

import (
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
)

func TestCSVToMarkdownKeepsHeader(t *testing.T) {
	markdown, err := csvToMarkdown([]byte("name,amount\nAlice,100\nBob,200\n"))
	if err != nil {
		t.Fatalf("csv: %v", err)
	}
	for _, want := range []string{"| name | amount |", "| --- | --- |", "| Alice | 100 |", "| Bob | 200 |"} {
		if !strings.Contains(markdown, want) {
			t.Fatalf("missing %q in:\n%s", want, markdown)
		}
	}
}

func TestCSVToMarkdownEscapesPipesAndNewlines(t *testing.T) {
	markdown, err := csvToMarkdown([]byte("a,b\n\"x|y\",\"line1\nline2\"\n"))
	if err != nil {
		t.Fatalf("csv: %v", err)
	}
	if !strings.Contains(markdown, `x\|y`) {
		t.Fatalf("pipe not escaped: %s", markdown)
	}
	if strings.Contains(markdown, "line1\nline2") {
		t.Fatalf("newline not flattened: %s", markdown)
	}
}

func TestXLSXToMarkdownRendersEverySheet(t *testing.T) {
	file := excelize.NewFile()
	defer file.Close()
	if err := file.SetCellValue("Sheet1", "A1", "region"); err != nil {
		t.Fatal(err)
	}
	if err := file.SetCellValue("Sheet1", "B1", "revenue"); err != nil {
		t.Fatal(err)
	}
	if err := file.SetCellValue("Sheet1", "A2", "华东"); err != nil {
		t.Fatal(err)
	}
	if err := file.SetCellValue("Sheet1", "B2", 42); err != nil {
		t.Fatal(err)
	}
	buf, err := file.WriteToBuffer()
	if err != nil {
		t.Fatalf("write xlsx: %v", err)
	}

	markdown, err := xlsxToMarkdown(buf.Bytes())
	if err != nil {
		t.Fatalf("xlsx: %v", err)
	}
	for _, want := range []string{"## Sheet: Sheet1", "| region | revenue |", "| 华东 | 42 |"} {
		if !strings.Contains(markdown, want) {
			t.Fatalf("missing %q in:\n%s", want, markdown)
		}
	}
}

func TestMarkdownTableCapsColumns(t *testing.T) {
	row := make([]string, maxTableColumns+5)
	for index := range row {
		row[index] = "x"
	}
	markdown := markdownTable([][]string{row, row})
	header := strings.Split(strings.Split(markdown, "\n")[0], "|")
	if len(header)-2 != maxTableColumns {
		t.Fatalf("columns = %d", len(header)-2)
	}
}
