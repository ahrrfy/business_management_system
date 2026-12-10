/**
 * واجهة قوالب الطباعة الموحّدة — برميل إعادة تصدير رقيق لوحدات `docs/` و`printTemplatesV2`.
 */
export type { ReceiptBrowserData } from "./docs/browserReceipts";

export {
  printSalesInvoiceV2,
  buildSalesInvoiceV2Html,
  printPurchaseInvoiceV2,
  buildPurchaseInvoiceV2Html,
  printQuotationV2,
  printWorkOrderV2,
  printStatementV2,
  printSalesReportV2,
  resolveDocBarcode,
} from "./printTemplatesV2";
export type {
  SalesInvoiceV2Data,
  PurchaseInvoiceV2Data,
  QuotationV2Data,
  WorkOrderV2Data,
  StatementV2Data,
  SalesReportV2Data,
  VoucherV2Data,
  WarehouseSlipV2Data,
} from "./printTemplatesV2";
export type { DocHeaderBarcode } from "./docHtml";
export type { PromoPrintSummary } from "./promoPrintSummary";
export {
  printInvoiceA4,
  printQuotation,
  printWorkOrder,
  type InvoicePrintData,
  type QuotationPrintData,
  type WorkOrderPrintData,
} from "./docs/v2DocumentAdapters";
export {
  printCustomerStmt,
  printSupplierStmt,
  type CustomerStmtPrintData,
  type SupplierStmtPrintData,
} from "./docs/v2StatementAdapters";
export { printARAging, printAPAging, type ARAgingPrintData, type APAgingPrintData } from "./docs/aging";
export { printBarcodeSheet, type BarcodeLabelItem } from "./docs/barcodeSheet";
export { printProductionDoc, type ProductionDocData } from "./docs/production";
export {
  buildBrowserReceiptHtml,
  printBrowserReceipt,
  printBrowserWorkOrderReceipt,
} from "./docs/browserReceipts";
export {
  buildShiftOpenHtml,
  printShiftOpenBrowser,
  buildShiftCloseHtml,
  printShiftCloseBrowser,
  type ShiftOpenData,
  type ShiftCloseData,
} from "./docs/shift";
