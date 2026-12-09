import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { logError } from "@/utils/errorHandler";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import {
  FileText,
  Download,
  Eye,
  X,
  Image as ImageIcon,
  Pencil,
  Check,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import { documentTypeLabel } from "@/lib/documentTypes";
import { isMixed, linesOf } from "@/lib/lineItems";
import { ReceiptLineItems } from "./ReceiptLineItems";
import {
  itemsOf,
  scanOf,
  useScanDocument,
  useScanningIds,
  type DocumentScan,
} from "@/hooks/useDocumentScan";

interface Receipt {
  id: string;
  file_path: string;
  file_type: string;
  document_type: string | null;
  description?: string | null;
  display_order: number | null;
  uploaded_at: string;
  /** The kept reading (SUBSTANTIATE_SPEC S11), when the query asks for it. */
  receipt_ocr_data?: DocumentScan | DocumentScan[] | null;
}

/** What was bought, short enough for one line under the document's name. */
function itemsSummary(items: string[]): string {
  if (items.length <= 3) return items.join(", ");
  return `${items.slice(0, 3).join(", ")} and ${items.length - 3} more`;
}

/**
 * The document's reading, on its own row (S7, S8): being read; couldn't be
 * read; or what it says was bought. Scan again is always there -- a document
 * the scan got wrong, or one attached before the scan existed, can be read
 * afresh.
 */
function ScanLine({
  reading,
  scan,
  onScan,
}: {
  reading: boolean;
  scan: DocumentScan | null;
  onScan: () => void;
}) {
  if (reading) {
    return (
      <p
        role="status"
        className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"
      >
        <Sparkles className="h-3 w-3 animate-pulse" aria-hidden="true" />
        Reading your document…
      </p>
    );
  }

  const again = (
    <button
      type="button"
      onClick={onScan}
      className="shrink-0 underline underline-offset-2 hover:opacity-80"
    >
      {scan ? "Scan again" : "Scan"}
    </button>
  );

  if (scan?.scan_status === "unreadable") {
    return (
      <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs">
        <span className="text-amber-700 dark:text-amber-500">
          Couldn&rsquo;t read this
        </span>
        {again}
      </p>
    );
  }

  const items = itemsOf(scan);
  return (
    <p className="mt-1 flex items-center gap-x-2 text-xs text-muted-foreground">
      {items.length > 0 && (
        <span className="min-w-0 truncate">{itemsSummary(items)}</span>
      )}
      {again}
    </p>
  );
}

interface ReceiptGalleryProps {
  expenseId: string;
  receipts: Receipt[];
  /** A document was removed from this expense, or put back by Undo. */
  onReceiptDeleted?: () => void;
  onReceiptUpdated?: () => void;
}

const DOCUMENT_TYPE_COLORS = {
  invoice: "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200",
  bill: "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200",
  payment_receipt:
    "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
  eob: "bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200",
  itemized_statement:
    "bg-indigo-100 text-indigo-800 dark:bg-indigo-900 dark:text-indigo-200",
  prescription_label:
    "bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200",
  payment_plan_agreement:
    "bg-teal-100 text-teal-800 dark:bg-teal-900 dark:text-teal-200",
  letter_of_medical_necessity:
    "bg-rose-100 text-rose-800 dark:bg-rose-900 dark:text-rose-200",
  receipt: "bg-gray-100 text-gray-800 dark:bg-gray-900 dark:text-gray-200",
  other:
    "bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200",
};

export function ReceiptGallery({
  expenseId,
  receipts,
  onReceiptDeleted,
  onReceiptUpdated,
}: ReceiptGalleryProps) {
  const [selectedReceipt, setSelectedReceipt] = useState<Receipt | null>(null);
  const [viewUrl, setViewUrl] = useState<string>("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [savingId, setSavingId] = useState<string | null>(null);
  const scan = useScanDocument();
  const scanning = useScanningIds();
  const queryClient = useQueryClient();

  const handleView = async (receipt: Receipt) => {
    try {
      const { data, error } = await supabase.storage
        .from("receipts")
        .createSignedUrl(receipt.file_path, 3600);

      if (error) throw error;

      setViewUrl(data.signedUrl);
      setSelectedReceipt(receipt);
    } catch (error) {
      logError("Error viewing receipt", error);
      toast.error("Error", {
        description: "Failed to load receipt for viewing",
      });
    }
  };

  const handleDownload = async (receipt: Receipt) => {
    try {
      const { data, error } = await supabase.storage
        .from("receipts")
        .download(receipt.file_path);

      if (error) throw error;

      const url = URL.createObjectURL(data);
      const a = document.createElement("a");
      a.href = url;
      a.download =
        receipt.description || receipt.file_path.split("/").pop() || "receipt";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      toast.success("Success", {
        description: "Receipt downloaded successfully",
      });
    } catch (error) {
      logError("Error downloading receipt", error);
      toast.error("Error", {
        description: "Failed to download receipt",
      });
    }
  };

  // ✕ removes the document from THIS expense only (SUBSTANTIATE_SPEC S5).
  //
  // It used to delete the receipts row outright, with no confirmation, and the
  // delete cascaded through receipt_invoices -- so the file vanished from every
  // expense it backed, and its stored file was left behind with nothing
  // pointing at it. One hospital bill routinely backs several instalments, so
  // one misclick unproved all of them. Now only the link goes; the document
  // stays in the library, and deleting it for good happens on the Documents
  // page, which warns first.
  const handleDetach = async (receiptId: string) => {
    try {
      const { error } = await supabase
        .from("receipt_invoices")
        .delete()
        .eq("receipt_id", receiptId)
        .eq("invoice_id", expenseId);
      if (error) throw error;

      onReceiptDeleted?.();
      // Back in the library's pickable list (S3).
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
      toast("Removed from this expense", {
        description: "It's still in Documents.",
        action: { label: "Undo", onClick: () => void reattach(receiptId) },
      });
    } catch (error) {
      logError("Error removing document from expense", error);
      toast.error("We couldn't remove that document. Please try again.");
    }
  };

  const reattach = async (receiptId: string) => {
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error("Not authenticated");
      const { error } = await supabase
        .from("receipt_invoices")
        .upsert(
          { receipt_id: receiptId, invoice_id: expenseId, user_id: user.id },
          { onConflict: "receipt_id,invoice_id", ignoreDuplicates: true },
        );
      if (error) throw error;
      onReceiptDeleted?.();
      // Put back is attached again: its kept reading refills the gaps and the
      // category check reruns (S7). No second read of the file (S11).
      scan.mutate({ receiptId, invoiceId: expenseId });
    } catch (error) {
      logError("Error re-attaching document", error);
      toast.error(
        "We couldn't put that document back. Attach it again from Documents.",
      );
    }
  };

  const startEditing = (receipt: Receipt) => {
    setEditingId(receipt.id);
    setEditingName(receipt.description ?? "");
  };

  const cancelEditing = () => {
    setEditingId(null);
    setEditingName("");
  };

  const saveName = async (receiptId: string) => {
    setSavingId(receiptId);
    try {
      const { error } = await supabase
        .from("receipts")
        .update({ description: editingName.trim() || null })
        .eq("id", receiptId);

      if (error) throw error;

      toast.success("Saved", { description: "Document name updated" });
      setEditingId(null);
      setEditingName("");
      onReceiptUpdated?.();
    } catch (error) {
      logError("Error updating receipt name", error);
      toast.error("Error", {
        description: "Failed to update document name",
      });
    } finally {
      setSavingId(null);
    }
  };

  const sortedReceipts = [...receipts].sort(
    (a, b) => (a.display_order ?? 0) - (b.display_order ?? 0),
  );

  if (receipts.length === 0) {
    return (
      <div className="text-center py-8 text-muted-foreground">
        <FileText className="mx-auto h-12 w-12 mb-2 opacity-50" />
        <p>No receipts uploaded</p>
      </div>
    );
  }

  return (
    <>
      <div className="space-y-3">
        {sortedReceipts.map((receipt) => {
          const typeLabel = documentTypeLabel(receipt.document_type);
          const typeColor =
            DOCUMENT_TYPE_COLORS[
              receipt.document_type as keyof typeof DOCUMENT_TYPE_COLORS
            ] ?? DOCUMENT_TYPE_COLORS.other;
          const isEditing = editingId === receipt.id;
          const isSaving = savingId === receipt.id;

          return (
            <div
              key={receipt.id}
              className="flex items-center gap-3 border rounded-lg p-3 bg-card hover:shadow-sm transition-shadow"
            >
              {/* File icon */}
              <div className="shrink-0 h-10 w-10 rounded-lg bg-muted flex items-center justify-center">
                {receipt.file_type.startsWith("image/") ? (
                  <ImageIcon className="h-5 w-5 text-muted-foreground" />
                ) : (
                  <FileText className="h-5 w-5 text-muted-foreground" />
                )}
              </div>

              {/* Name + type */}
              <div className="flex-1 min-w-0">
                {isEditing ? (
                  <div className="flex items-center gap-2">
                    <Input
                      autoFocus
                      className="h-8 text-sm"
                      placeholder="Document name…"
                      value={editingName}
                      onChange={(e) => setEditingName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveName(receipt.id);
                        if (e.key === "Escape") cancelEditing();
                      }}
                    />
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 shrink-0 text-primary"
                      disabled={isSaving}
                      onClick={() => saveName(receipt.id)}
                    >
                      <Check className="h-4 w-4" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 shrink-0"
                      onClick={cancelEditing}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 group/name">
                    <span className="text-sm font-medium truncate">
                      {receipt.description || typeLabel}
                    </span>
                    <button
                      onClick={() => startEditing(receipt)}
                      className="opacity-0 group-hover/name:opacity-100 transition-opacity text-muted-foreground hover:text-foreground"
                      title="Rename"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  </div>
                )}
                <div className="flex items-center gap-2 mt-0.5">
                  <Badge className={`text-[10px] px-1.5 py-0 ${typeColor}`}>
                    {typeLabel}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    Uploaded{" "}
                    {new Date(receipt.uploaded_at).toLocaleDateString()}
                  </span>
                </div>
                <ScanLine
                  reading={scanning.has(receipt.id)}
                  scan={scanOf(receipt)}
                  onScan={() =>
                    scan.mutate({
                      receiptId: receipt.id,
                      invoiceId: expenseId,
                      rescan: true,
                    })
                  }
                />
                {(() => {
                  const read = scanOf(receipt);
                  const lines = linesOf(read?.metadata_full);
                  if (scanning.has(receipt.id) || !isMixed(lines)) return null;
                  return (
                    <ReceiptLineItems
                      // A rescan replaces the lines; start the checkboxes over.
                      key={JSON.stringify(lines)}
                      expenseId={expenseId}
                      receiptId={receipt.id}
                      lines={lines}
                      receiptTotal={read?.extracted_amount ?? null}
                    />
                  );
                })()}
              </div>

              {/* Actions */}
              <div className="flex items-center gap-1 shrink-0">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleView(receipt)}
                >
                  <Eye className="h-4 w-4 mr-1" />
                  View
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleDownload(receipt)}
                >
                  <Download className="h-4 w-4 mr-1" />
                  Download
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 text-muted-foreground hover:text-destructive"
                  onClick={() => handleDetach(receipt.id)}
                  aria-label="Remove from this expense"
                  title="Remove from this expense"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <Dialog
        open={!!selectedReceipt}
        onOpenChange={() => setSelectedReceipt(null)}
      >
        <DialogContent className="max-w-4xl max-h-[90vh] overflow-auto">
          <DialogHeader>
            <DialogTitle>
              {selectedReceipt?.description ||
                (selectedReceipt &&
                  documentTypeLabel(selectedReceipt.document_type))}
            </DialogTitle>
          </DialogHeader>
          {selectedReceipt && viewUrl && (
            <div className="mt-4">
              {selectedReceipt.file_type.startsWith("image/") ? (
                <img
                  src={viewUrl}
                  alt="Receipt"
                  className="w-full rounded-lg"
                />
              ) : (
                <iframe
                  src={viewUrl}
                  className="w-full h-[70vh] rounded-lg"
                  title="Receipt viewer"
                />
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
