import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { safeLog } from "@/utils/errorHandler";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";

const MAX_LENGTH = 2000;

const CATEGORIES = [
  { value: "bug", label: "Something's broken" },
  { value: "idea", label: "Idea or request" },
  { value: "other", label: "Other" },
] as const;

const schema = z.object({
  category: z.enum(["bug", "idea", "other"]),
  message: z
    .string()
    .trim()
    .min(1, "Tell us a little about it.")
    .max(MAX_LENGTH, `Please keep it under ${MAX_LENGTH} characters.`),
});
type FeedbackValues = z.infer<typeof schema>;

interface FeedbackDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * The "Send feedback" form. Opened from the sidebar (desktop) and the menu
 * sheet (mobile), so it is reachable from every page that uses
 * AuthenticatedLayout.
 *
 * Submits through the submit-feedback edge function, which saves the text to
 * user_feedback and sends the team a notice that does NOT contain the text
 * (it may hold health details). The current route is attached so a report
 * like "this button does nothing" can be traced to a screen.
 */
export function FeedbackDialog({ open, onOpenChange }: FeedbackDialogProps) {
  const location = useLocation();
  const form = useForm<FeedbackValues>({
    resolver: zodResolver(schema),
    defaultValues: { category: "bug", message: "" },
  });

  // Fresh form each time it opens, so a sent message is not sitting there
  // the next time.
  useEffect(() => {
    if (open) form.reset({ category: "bug", message: "" });
  }, [open, form]);

  const submit = useMutation({
    mutationFn: async (values: FeedbackValues) => {
      const { data, error } = await supabase.functions.invoke(
        "submit-feedback",
        { body: { ...values, page_path: location.pathname } },
      );
      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      toast.success("Thanks! Your feedback was sent.");
      onOpenChange(false);
    },
    onError: (error) => {
      safeLog("Feedback submit failed", error);
      toast.error("We couldn't send your feedback. Please try again.");
    },
  });

  const messageLength = form.watch("message").length;

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <Form {...form}>
        <form
          onSubmit={form.handleSubmit((values) => submit.mutate(values))}
          className="flex flex-col min-h-0"
        >
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>Send feedback</ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              Found a problem or wish Reclaim did something? Tell us. Only the
              Reclaim team reads this.
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>

          <ResponsiveDialogBody className="space-y-4">
            <FormField
              control={form.control}
              name="category"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>What kind of feedback?</FormLabel>
                  <FormControl>
                    <RadioGroup
                      value={field.value}
                      onValueChange={field.onChange}
                      className="flex flex-wrap gap-4"
                    >
                      {CATEGORIES.map((c) => (
                        <div key={c.value} className="flex items-center gap-2">
                          <RadioGroupItem
                            value={c.value}
                            id={`feedback-${c.value}`}
                          />
                          <Label
                            htmlFor={`feedback-${c.value}`}
                            className="font-normal"
                          >
                            {c.label}
                          </Label>
                        </div>
                      ))}
                    </RadioGroup>
                  </FormControl>
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="message"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Your feedback</FormLabel>
                  <FormControl>
                    <Textarea
                      {...field}
                      rows={5}
                      maxLength={MAX_LENGTH}
                      placeholder="What happened, or what would you like to see?"
                    />
                  </FormControl>
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <FormMessage />
                    <span className="ml-auto">
                      {messageLength}/{MAX_LENGTH}
                    </span>
                  </div>
                </FormItem>
              )}
            />
          </ResponsiveDialogBody>

          <ResponsiveDialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={submit.isPending}>
              {submit.isPending ? "Sending…" : "Send feedback"}
            </Button>
          </ResponsiveDialogFooter>
        </form>
      </Form>
    </ResponsiveDialog>
  );
}
