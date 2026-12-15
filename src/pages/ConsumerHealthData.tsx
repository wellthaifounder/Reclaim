// Consumer Health Data Privacy Policy.
//
// Washington's My Health My Data Act (RCW 19.373) requires a policy for
// "consumer health data" that is separate from the general privacy policy and
// linked from the homepage (the Footer link). Other states (Nevada SB 370,
// Connecticut) have similar rules. Written 2026-12-15 for the free-beta launch;
// have a privacy lawyer review it before relying on it.
import { Navigation } from "@/components/Navigation";
import { Footer } from "@/components/Footer";

const CONTACT = "wellth.ai.founder@gmail.com";

const Section = ({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) => (
  <section className="mb-8">
    <h2 className="mb-3 text-xl font-semibold">{title}</h2>
    <div className="space-y-3 text-sm leading-relaxed text-muted-foreground">
      {children}
    </div>
  </section>
);

const ConsumerHealthData = () => {
  return (
    <div className="min-h-screen bg-background">
      <Navigation />
      <main className="container mx-auto max-w-3xl px-4 py-12">
        <article className="prose prose-slate max-w-none">
          <h1 className="mb-2 text-3xl font-bold">
            Consumer Health Data Privacy Policy
          </h1>
          <p className="mb-8 text-sm text-muted-foreground">
            Effective Date: December 15, 2026
          </p>

          <Section title="1. About this policy">
            <p>
              Some state laws, including Washington's My Health My Data Act,
              give you rights over "consumer health data": information that
              identifies you and relates to your physical or mental health. This
              policy explains what consumer health data Reclaim collects, why,
              who it is shared with, and how to use your rights. It supplements
              our{" "}
              <a href="/privacy" className="text-primary underline">
                Privacy Policy
              </a>
              .
            </p>
          </Section>

          <Section title="2. What we collect and why">
            <ul className="list-disc space-y-2 pl-6">
              <li>
                <strong>Medical expenses</strong> — the provider or store, date,
                amount, and who the care was for, from bank charges you connect,
                receipts you upload, or emails you forward. Used to track your
                spending and check whether it qualifies for HSA reimbursement.
              </li>
              <li>
                <strong>Contents of medical documents</strong> — bills,
                receipts, explanations of benefits and letters of medical
                necessity can show services, prescriptions, products and
                sometimes diagnoses. Used to fill in and document your expenses.
              </li>
              <li>
                <strong>Eligibility results</strong> — whether an expense
                appears to qualify under IRS Publication 502. Derived from the
                above.
              </li>
              <li>
                <strong>Mileage to care</strong> — trips you log to medical
                appointments. Used to calculate the deductible mileage amount.
              </li>
              <li>
                <strong>Household members</strong> — names of the people you
                add, so expenses can be recorded for the right person.
              </li>
            </ul>
            <p>
              We collect only what is needed to provide the features you use. We
              do not use consumer health data for advertising, we do not sell
              it, and we do not collect precise location.
            </p>
          </Section>

          <Section title="3. Where it comes from">
            <p>
              From you (uploads, entries and forwarded emails), from your bank
              through Plaid when you connect an account, and from our own
              analysis of those records.
            </p>
          </Section>

          <Section title="4. Who we share it with">
            <p>
              Only with service providers that process it for us under contract:
              Supabase (database and storage), Google Cloud Vertex AI (reading
              documents and checking eligibility, under a health-data
              agreement), Vercel (hosting) and Resend (email delivery).
            </p>
            <p>
              If you choose to connect Claude, made by Anthropic, Reclaim sends
              Claude the records it asks for on your behalf. That sharing
              happens only after you connect it, and you can disconnect at any
              time in Settings.
            </p>
            <p>We may also disclose information when the law requires it.</p>
          </Section>

          <Section title="5. Your rights">
            <p>You can ask us to:</p>
            <ul className="list-disc space-y-2 pl-6">
              <li>
                Confirm whether we collect, share or sell your consumer health
                data, and give you a copy of it
              </li>
              <li>
                Give you a list of the third parties and affiliates we have
                shared it with, and how to contact them
              </li>
              <li>
                Delete it. You can delete your account and data yourself in
                Settings, or ask us to
              </li>
              <li>Withdraw any consent you gave us to collect or share it</li>
            </ul>
            <p>
              To make a request, email{" "}
              <a href={`mailto:${CONTACT}`} className="text-primary underline">
                {CONTACT}
              </a>{" "}
              from the address on your account. We will respond within 45 days,
              and may extend that once by another 45 days when reasonably
              necessary, telling you why. We will not treat you differently for
              using these rights.
            </p>
          </Section>

          <Section title="6. Appeals">
            <p>
              If we decline your request, you can appeal by replying to our
              decision or emailing{" "}
              <a href={`mailto:${CONTACT}`} className="text-primary underline">
                {CONTACT}
              </a>{" "}
              with "Appeal" in the subject. We will answer within 45 days and
              explain our decision. If your appeal is denied, you can contact
              the Washington State Attorney General at{" "}
              <a
                href="https://www.atg.wa.gov/file-complaint"
                className="text-primary underline"
                target="_blank"
                rel="noopener noreferrer"
              >
                atg.wa.gov/file-complaint
              </a>
              , or your own state's attorney general.
            </p>
          </Section>
        </article>
      </main>
      <Footer />
    </div>
  );
};

export default ConsumerHealthData;
