/**
 * Styled native Excel (.xlsx) export tests for Rich Sheet Editor metadata
 * (`<!-- morehelm-sheet-style: {...} -->`) in `packages/shared/src/xlsx-core.ts`.
 */
import { describe, expect, it } from 'vitest'
import { buildSheetXlsxEntries } from '@morehelm/shared'

function decodeEntry(entries: ReturnType<typeof buildSheetXlsxEntries>, name: string): string {
  const found = entries.find((e) => e.name === name)
  if (!found) throw new Error(`missing entry ${name}`)
  return new TextDecoder().decode(found.content)
}

describe('Rich Sheet styled native .xlsx export (xlsx-core.ts)', () => {
  it('exports cell fonts, bold/italic/underline/strike, colors, fills, alignment, wrap, numFmts, colWidths, and freezeHeader', () => {
    const stylePayload = {
      v: 1,
      sheets: {
        '0': {
          freezeHeader: true,
          colWidths: { '0': 225, '1': 150 },
          cells: {
            A2: {
              fontFamily: 'serif',
              fontSizePx: 14,
              bold: true,
              italic: true,
              underline: true,
              strike: true,
              textColor: 'blue',
              fillColor: 'amber',
              align: 'center',
              wrap: true,
            },
            B2: { numFmt: 'currency', decimals: 2, align: 'right' },
            C2: { numFmt: 'percent', decimals: 1, textColor: 'green' },
            D2: { numFmt: 'number', decimals: 3 },
            E2: { numFmt: 'date' },
            B3: { bold: true, numFmt: 'currency', decimals: 2 },
          },
        },
        '1': {
          freezeHeader: false,
          cells: {
            A1: { fontFamily: 'mono', fillColor: 'purple' },
          },
        },
      },
    }

    const csv = [
      '--- sheet: Budget ---',
      'Category,Amount,Margin,Ratio,Date',
      'Hosting,1250.5,0.245,1.2345,2026-05-01',
      'Total,=SUM(B2:B2),=C2,=D2,2026-05-31',
      '--- sheet: Notes ---',
      'Key,Value',
      'Env,Prod',
      `<!-- morehelm-sheet-style: ${JSON.stringify(stylePayload)} -->`,
    ].join('\n')

    const entries = buildSheetXlsxEntries(csv, 'Fallback')
    const stylesXml = decodeEntry(entries, 'xl/styles.xml')
    const sheet1Xml = decodeEntry(entries, 'xl/worksheets/sheet1.xml')
    const sheet2Xml = decodeEntry(entries, 'xl/worksheets/sheet2.xml')

    // Style metadata comment must never appear inside worksheet cells.
    expect(sheet1Xml).not.toContain('morehelm-sheet-style')
    expect(sheet2Xml).not.toContain('morehelm-sheet-style')

    // Rich font, underline, strike, color, fill, wrap, alignment, and custom numFmts in styles.xml.
    expect(stylesXml).toContain('<name val="Georgia"/>')
    expect(stylesXml).toContain('<name val="Consolas"/>')
    expect(stylesXml).toContain('<b/>')
    expect(stylesXml).toContain('<i/>')
    expect(stylesXml).toContain('<u/>')
    expect(stylesXml).toContain('<strike/>')
    expect(stylesXml).toContain('FF1D4ED8') // blue text
    expect(stylesXml).toContain('FFFEF3C7') // amber fill
    expect(stylesXml).toContain('FFF3E8FF') // purple fill
    expect(stylesXml).toContain('horizontal="center"')
    expect(stylesXml).toContain('wrapText="1"')
    expect(stylesXml).toContain('formatCode="0.0%"')
    expect(stylesXml).toContain('formatCode="#,##0.000"')
    expect(stylesXml).toContain('formatCode="yyyy-mm-dd"')

    // Custom column widths on sheet1 (225px / 7.5 = 30.0, 150px / 7.5 = 20.0).
    expect(sheet1Xml).toContain('min="1" max="1" width="30.0"')
    expect(sheet1Xml).toContain('min="2" max="2" width="20.0"')

    // Freeze pane honored per sheet (true on sheet1, false on sheet2).
    expect(sheet1Xml).toContain('state="frozen"')
    expect(sheet2Xml).not.toContain('state="frozen"')

    // Formula on B3 preserved with <f> AND non-default currency bold style index.
    expect(sheet1Xml).toMatch(/<c r="B3" t="n" s="[4-9]\d*"><f>SUM\(B2:B2\)<\/f><v>1250\.5<\/v><\/c>/)

    // ISO date on E2 emitted as Excel serial date number (2026-05-01 = 46143).
    expect(sheet1Xml).toMatch(/<c r="E2" t="n" s="[4-9]\d*"><v>46143<\/v><\/c>/)
  })

  it('remains 100% backward compatible for plain unstyled CSV workbooks', () => {
    const csv = 'Item,Price,Rate\nAlpha,$12.50,15%\nTotal,=SUM(B2:B2),=C2'
    const entries = buildSheetXlsxEntries(csv, 'Plain')
    const sheet1Xml = decodeEntry(entries, 'xl/worksheets/sheet1.xml')

    expect(sheet1Xml).toContain('<c r="A1" t="inlineStr" s="1">')
    expect(sheet1Xml).toContain('<c r="B2" t="n" s="2"><v>12.5</v></c>')
    expect(sheet1Xml).toContain('<c r="C2" t="n" s="3"><v>0.15</v></c>')
    expect(sheet1Xml).toContain('<f>SUM(B2:B2)</f>')
    expect(sheet1Xml).toContain('state="frozen"')
  })
})
