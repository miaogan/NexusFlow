package processing

import (
	"bytes"
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"strings"

	"github.com/nexusflow/nexusflow/backend/internal/mineru"
	"github.com/nexusflow/nexusflow/backend/internal/state"
	"github.com/xuri/excelize/v2"
)

const (
	maxTableRows    = 5000
	maxTableColumns = 50
	maxTableCell    = 500
	maxTableBytes   = 64 << 20
)

// parseTableDocument converts CSV/XLSX into Markdown tables. It bypasses MinerU
// because spreadsheets have a deterministic structure and should keep the
// normal parse → index pipeline without an external parser.
func (w *Worker) parseTableDocument(ctx context.Context, task state.Task) (mineru.Document, error) {
	if w.objects == nil {
		return mineru.Document{}, fmt.Errorf("object store is required for table parsing")
	}
	key := strings.TrimSpace(task.Metadata["object_key"])
	if key == "" {
		return mineru.Document{}, fmt.Errorf("object_key is missing for table task")
	}
	rc, err := w.objects.Get(ctx, key)
	if err != nil {
		return mineru.Document{}, fmt.Errorf("open table object: %w", err)
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, maxTableBytes))
	if err != nil {
		return mineru.Document{}, fmt.Errorf("read table object: %w", err)
	}
	name := strings.TrimSpace(task.Metadata["file_name"])
	if name == "" {
		name = "表格"
	}
	switch strings.ToLower(strings.TrimSpace(task.Metadata["file_type"])) {
	case "csv":
		markdown, err := csvToMarkdown(data)
		if err != nil {
			return mineru.Document{}, err
		}
		return mineru.Document{
			Markdown: "# " + name + "\n\n" + markdown,
		}, nil
	case "xlsx":
		markdown, err := xlsxToMarkdown(data)
		if err != nil {
			return mineru.Document{}, err
		}
		return mineru.Document{
			Markdown: "# " + name + "\n\n" + markdown,
		}, nil
	default:
		return mineru.Document{}, fmt.Errorf("unsupported table type %q", task.Metadata["file_type"])
	}
}

func csvToMarkdown(data []byte) (string, error) {
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	reader := csv.NewReader(bytes.NewReader(data))
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true
	reader.TrimLeadingSpace = true
	rows := make([][]string, 0, 64)
	for len(rows) < maxTableRows {
		record, err := reader.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", fmt.Errorf("read csv: %w", err)
		}
		rows = append(rows, record)
	}
	return markdownTable(rows), nil
}

func xlsxToMarkdown(data []byte) (string, error) {
	file, err := excelize.OpenReader(bytes.NewReader(data))
	if err != nil {
		return "", fmt.Errorf("open xlsx: %w", err)
	}
	defer file.Close()

	var builder strings.Builder
	for _, sheet := range file.GetSheetList() {
		rows, err := file.GetRows(sheet)
		if err != nil {
			return "", fmt.Errorf("read sheet %s: %w", sheet, err)
		}
		if len(rows) > maxTableRows {
			rows = rows[:maxTableRows]
		}
		builder.WriteString("## Sheet: ")
		builder.WriteString(sheet)
		builder.WriteString("\n\n")
		builder.WriteString(markdownTable(rows))
		builder.WriteString("\n\n")
	}
	return strings.TrimSpace(builder.String()), nil
}

// markdownTable renders rows as a Markdown table with a stable column width so
// downstream chunking keeps the header next to the body.
func markdownTable(rows [][]string) string {
	if len(rows) == 0 {
		return "_空表格_"
	}
	width := 0
	for _, row := range rows {
		if len(row) > width {
			width = len(row)
		}
	}
	if width == 0 {
		return "_空表格_"
	}
	if width > maxTableColumns {
		width = maxTableColumns
	}
	cell := func(row []string, index int) string {
		if index >= len(row) {
			return ""
		}
		value := strings.ReplaceAll(row[index], "\r", " ")
		value = strings.ReplaceAll(value, "\n", " ")
		value = strings.ReplaceAll(value, "|", `\|`)
		value = strings.TrimSpace(value)
		if len(value) > maxTableCell {
			value = value[:maxTableCell]
		}
		if value == "" && index == 0 {
			return " "
		}
		return value
	}
	var builder strings.Builder
	header := make([]string, width)
	for index := 0; index < width; index++ {
		header[index] = cell(rows[0], index)
		if strings.TrimSpace(header[index]) == "" {
			header[index] = fmt.Sprintf("列%d", index+1)
		}
	}
	builder.WriteString("| " + strings.Join(header, " | ") + " |\n")
	separator := make([]string, width)
	for index := range separator {
		separator[index] = "---"
	}
	builder.WriteString("| " + strings.Join(separator, " | ") + " |\n")
	for _, row := range rows[1:] {
		cells := make([]string, width)
		for index := 0; index < width; index++ {
			cells[index] = cell(row, index)
		}
		builder.WriteString("| " + strings.Join(cells, " | ") + " |\n")
	}
	return strings.TrimRight(builder.String(), "\n")
}
