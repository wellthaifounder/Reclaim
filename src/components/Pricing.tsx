import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Check, X } from "lucide-react";
import { useSubscription } from "@/contexts/SubscriptionContext";
import { useNavigate } from "react-router-dom";
import { ROICalculator } from "@/components/pricing/ROICalculator";
import { useScrollAnimation } from "@/hooks/useScrollAnimation";
import { analytics } from "@/lib/analytics";
import {
  BETA_INCLUDED,
  FREE_BETA,
  TIER_PRICING,
  formatAmount,
  periodLabel,
} from "@/lib/pricing";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";

const SECURITY_ANSWER =
  "Your data is encrypted in transit and at rest, and each account can only reach its own records. We never see your bank login or store card numbers, and receipt reading runs on Google Cloud under a health-data agreement.";

// Shown while FREE_BETA is on: the plan questions below would describe plans
// that are not on sale.
const betaFaqs = [
  {
    question: "Is Reclaim really free?",
    answer:
      "Yes. Everything is included while Reclaim is in beta. Before paid plans start, we'll tell you what they include and what they cost. Nothing is ever charged unless you choose a plan, and we never delete your data.",
  },
  {
    question: "Do I need an HSA to use Reclaim?",
    answer:
      "No. Reclaim works without one: you still get organized, audit-ready records of your medical spending. With an HSA, you can also build claim packets to reimburse yourself.",
  },
  {
    question: "Is my financial data secure?",
    answer: SECURITY_ANSWER,
  },
];

const faqs = [
  {
    question: "Do I need an HSA to use Reclaim?",
    answer:
      "No. Reclaim works without one -- you still get bank-connected expense tracking and organized, audit-ready records. With an HSA, you also get eligibility checking against your account and investment tracking.",
  },
  {
    question: "Can I switch plans anytime?",
    answer:
      "Yes, anytime. Upgrading charges a prorated amount right away. Downgrading credits your next billing cycle.",
  },
  {
    question: "What happens if I exceed my plan limits?",
    answer:
      "On the free plan, you'll be prompted to upgrade when you hit 50 bills. We'll never charge you without permission or delete your data.",
  },
  {
    question: "Is my financial data secure?",
    answer:
      // Was "fully compliant with healthcare data regulations (HIPAA)" -- a
      // compliance claim nobody has certified. Say what is actually done.
      SECURITY_ANSWER,
  },
  {
    question: "What payment methods do you accept?",
    answer:
      "We accept all major credit cards, debit cards, and digital wallets. Payments are processed securely through Stripe.",
  },
];

const pricingTiers = [
  {
    name: "Starter",
    price: "$0",
    period: "forever",
    description: "Perfect for testing the waters with basic tracking",
    features: [
      { text: "Up to 50 bills/month", included: true },
      { text: "Manual expense entry", included: true },
      { text: "Basic receipt storage (50 MB)", included: true },
      { text: "Smart expense categorization", included: true },
      { text: "Simple reimbursement PDFs", included: true },
      { text: "Receipt OCR automation", included: false },
      { text: "Bank account connections", included: false },
      { text: "Advanced analytics", included: false },
    ],
    cta: "Start Free",
    popular: false,
  },
  {
    name: "Plus",
    price: formatAmount(TIER_PRICING.plus.amount),
    period: periodLabel(TIER_PRICING.plus.interval),
    description: "For anyone serious about saving on healthcare costs",
    features: [
      { text: "All Starter features", included: true },
      { text: "Unlimited bills/month", included: true },
      { text: "Receipt OCR automation", included: true },
      { text: "Bank/card integration via Plaid", included: true },
      { text: "Pre-Purchase Decision Tool", included: true },
      { text: "Link transactions to bills", included: true },
      { text: "Multiple payment method tracking", included: true },
      { text: "Rewards optimization alerts", included: true },
      { text: "Advanced analytics & reports", included: true },
      { text: "Document storage (500 MB)", included: true },
      { text: "HSA eligibility detection", included: true },
      { text: "AI-Powered Insights", included: false },
      { text: "Investment tracking", included: false },
    ],
    cta: "Start 14-Day Trial",
    popular: true,
  },
  {
    name: "Premium",
    price: formatAmount(TIER_PRICING.premium.amount),
    period: periodLabel(TIER_PRICING.premium.interval),
    description: "Maximum automation for high healthcare spenders",
    features: [
      { text: "All Plus features", included: true },
      { text: "AI-Powered Insights & forecasting", included: true },
      { text: "HSA Investment Vault Tracker", included: true },
      { text: "Tax optimization reports", included: true },
      { text: "Multi-year expense tracking", included: true },
      { text: "Export analytics to PDF/CSV", included: true },
      { text: "Priority support (1hr response)", included: true },
      { text: "Advanced payment strategy modeling", included: true },
      { text: "Unlimited document storage", included: true },
      { text: "Family expense consolidation", included: true },
    ],
    cta: "Start 14-Day Trial",
    popular: false,
  },
];

export const Pricing = () => {
  const { createCheckoutSession } = useSubscription();
  const navigate = useNavigate();
  const { ref: headerRef, isVisible: headerVisible } = useScrollAnimation({
    threshold: 0.3,
  });
  const { ref: cardsRef, isVisible: cardsVisible } = useScrollAnimation({
    threshold: 0.1,
  });
  const { ref: faqRef, isVisible: faqVisible } = useScrollAnimation({
    threshold: 0.1,
  });

  const handleCTA = (tierName: string) => {
    analytics.pricingView(tierName);
    if (tierName === "Starter") {
      navigate("/auth?signup=1");
    } else if (tierName === "Plus") {
      createCheckoutSession("plus");
    } else if (tierName === "Premium") {
      createCheckoutSession("premium");
    }
  };

  return (
    <section id="pricing" className="py-12 sm:py-16 lg:py-24 xl:py-32">
      <div className="container mx-auto px-4 sm:px-6">
        {/* Header */}
        <div
          ref={headerRef}
          className={`mx-auto max-w-3xl text-center mb-8 sm:mb-12 scroll-fade-in ${headerVisible ? "visible" : ""}`}
        >
          <h2 className="mb-4 text-2xl sm:text-3xl lg:text-4xl xl:text-5xl font-bold">
            Pricing
          </h2>
          <p className="text-base sm:text-lg lg:text-xl text-muted-foreground px-4 sm:px-0">
            {FREE_BETA
              ? "Reclaim is free while it's in beta. See what you'd actually get back below."
              : "Start free. See what you'd actually get back below."}
          </p>
        </div>

        {/* ROI Calculator */}
        <ROICalculator />

        {/* Free beta: one card listing only what exists today. */}
        {FREE_BETA && (
          <div
            ref={cardsRef}
            className={`mx-auto mt-12 sm:mt-16 max-w-md scroll-fade-in ${cardsVisible ? "visible" : ""}`}
          >
            <Card className="border-primary shadow-lg ring-2 ring-primary/20">
              <CardHeader>
                <CardTitle className="text-2xl">Free during beta</CardTitle>
                <CardDescription>
                  Everything Reclaim does, at no cost while we're in beta.
                </CardDescription>
                <div className="mt-4">
                  <span className="text-4xl font-bold">$0</span>
                </div>
              </CardHeader>
              <CardContent className="flex flex-1 flex-col">
                <Button
                  className="mb-6 w-full"
                  size="lg"
                  onClick={() => {
                    analytics.pricingView("Beta");
                    navigate("/auth?signup=1");
                  }}
                >
                  Create your free account
                </Button>
                <ul className="space-y-3 text-sm">
                  {BETA_INCLUDED.map((text) => (
                    <li key={text} className="flex items-start gap-3">
                      <Check className="h-5 w-5 shrink-0 text-primary" />
                      <span>{text}</span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </div>
        )}

        {/* Pricing Cards */}
        {!FREE_BETA && (
          <div
            ref={cardsRef}
            className={`mx-auto mt-12 sm:mt-16 grid max-w-6xl gap-6 sm:gap-8 grid-cols-1 md:grid-cols-3 scroll-fade-in ${cardsVisible ? "visible" : ""}`}
          >
            {pricingTiers.map((tier) => (
              <Card
                key={tier.name}
                className={`relative flex flex-col ${
                  tier.popular
                    ? "border-primary shadow-lg ring-2 ring-primary/20"
                    : ""
                }`}
              >
                {/* Was a "Most Popular" badge -- an unverifiable usage claim
                  on a page that otherwise labels every estimate as an
                  estimate. Two rounds of blind design review called it a
                  conversion-nudge pattern out of place here. The border and
                  ring below still mark this as the suggested plan; that's a
                  design choice, not a claimed fact. */}

                <CardHeader>
                  <CardTitle className="text-2xl">{tier.name}</CardTitle>
                  <CardDescription className="min-h-12">
                    {tier.description}
                  </CardDescription>
                  <div className="mt-4">
                    <span className="text-4xl font-bold">{tier.price}</span>
                    {tier.period && (
                      <span className="text-muted-foreground">
                        {" "}
                        {tier.period}
                      </span>
                    )}
                  </div>
                </CardHeader>

                <CardContent className="flex flex-1 flex-col">
                  <Button
                    className="mb-6 w-full"
                    variant={tier.popular ? "default" : "outline"}
                    size="lg"
                    onClick={() => handleCTA(tier.name)}
                  >
                    {tier.cta}
                  </Button>

                  <ul className="space-y-3 text-sm">
                    {tier.features.map((feature, index) => (
                      <li key={index} className="flex items-start gap-3">
                        {feature.included ? (
                          <Check className="h-5 w-5 shrink-0 text-primary" />
                        ) : (
                          <X className="h-5 w-5 shrink-0 text-muted-foreground/40" />
                        )}
                        <span
                          className={
                            feature.included ? "" : "text-muted-foreground"
                          }
                        >
                          {feature.text}
                        </span>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {/* FAQ Section */}
        <div
          ref={faqRef}
          className={`mx-auto mt-24 max-w-3xl scroll-fade-in delay-200 ${faqVisible ? "visible" : ""}`}
        >
          <h3 className="mb-8 text-center text-2xl font-bold">
            Frequently Asked Questions
          </h3>
          {/* Was six always-open Q&As -- on mobile that's a long stretch of
              scrolling to reach the closing CTA below. An accordion (closed
              by default) keeps every answer available without the length
              cost. */}
          <Accordion type="single" collapsible className="w-full">
            {(FREE_BETA ? betaFaqs : faqs).map((faq) => (
              <AccordionItem key={faq.question} value={faq.question}>
                <AccordionTrigger className="text-left font-semibold">
                  {faq.question}
                </AccordionTrigger>
                <AccordionContent className="text-muted-foreground">
                  {faq.answer}
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </div>
      </div>
    </section>
  );
};
