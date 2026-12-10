import type { ReactNode } from "react";
import { VIDEO_MAX_SECONDS } from "@/lib/video";
import { MESSAGE_LIMIT } from "@/v2/lib/message";
import { PINATA_HEIGHT_IN } from "@/v2/lib/text";

export const metadata = {
  title: "FAQ — Piñatagrams Builder",
  description:
    "How to build and send a Piñatagram: treats, your own design, messages and video messages, delivery dates, tracking and refunds.",
};

const SUPPORT = "support@pinatagrams.com";
const Support = () => <a href={`mailto:${SUPPORT}`}>{SUPPORT}</a>;

type Item = { q: string; a: ReactNode };

/**
 * The builder's FAQ. Modelled on pinatagrams.com/pages/faq, with the answers
 * changed where building one here works differently (your own design, a
 * date and address per piñata, the delivery guarantee, video messages).
 * Prices and the list of treats change with the catalog, so the answers
 * point at the step that shows them instead of repeating them.
 */
const SECTIONS: { title: string; items: Item[] }[] = [
  {
    title: "About Piñatagrams",
    items: [
      {
        q: "What is a Piñatagram?",
        a: (
          <>
            <p>
              A Piñatagram is a miniature piñata, {PINATA_HEIGHT_IN} inches tall, that arrives
              filled with treats in its own display box, with your design on the front and your
              message inside. You build it here and we mail it to make someone&apos;s day.
            </p>
            <p>Every Piñatagram ships in its own box, so two sent to one address may arrive separately.</p>
          </>
        ),
      },
      {
        q: "What kind of candy is inside?",
        a: (
          <p>
            The classic candy mix has Sour Patch Kids (Tropical, Original and Watermelon), Jolly
            Ranchers, Swedish Fish, Airheads, Dum-Dums, Double Bubble gum and Tootsie Rolls.
          </p>
        ),
      },
      {
        q: "Do you have candy-free options?",
        a: (
          <p>
            Yes. On the Treats step you can swap the candy for something else, such as a
            candy-free School Fun Pack, dog treats, cat treats, or{" "}
            <a href="https://eatrealsy.com/">Realsy</a> nut-butter-filled dates. The step shows
            what is available right now.
          </p>
        ),
      },
      {
        q: "Do they have to smash the Piñatagram?",
        a: (
          <p>
            Not at all! There is a flap on the piñata for getting the treats out, so it stays in
            one piece. Many people keep theirs on display for good.
          </p>
        ),
      },
    ],
  },
  {
    title: "Designing yours",
    items: [
      {
        q: "Can I use my own photo or design?",
        a: (
          <>
            <p>
              Yes, and there is no minimum. On the Design step, pick one of our designs or choose
              your own photo, text or artwork for the front of the box.
            </p>
            <p>
              Sending 15 or more with your own graphics? Visit{" "}
              <a href="https://www.pinatagrams.com/pages/bulk-orders">Bulk Orders</a>.
            </p>
          </>
        ),
      },
      {
        q: "Where do I write my message, and where does it appear?",
        a: (
          <>
            <p>
              Write it on the Message step, up to {MESSAGE_LIMIT} characters. Say &ldquo;Thank
              you&rdquo;, &ldquo;Happy birthday&rdquo;, &ldquo;I love you&rdquo; or practically
              anything. It is printed inside the box, on the flap by the piñata&apos;s front legs.
            </p>
            <p>We reserve the right to refuse violent or threatening messages.</p>
          </>
        ),
      },
      {
        q: "Can I add a video message?",
        a: (
          <p>
            Yes. On the Message step, tap &ldquo;Add a video message&rdquo; and record a video or
            pick one from your phone, up to {Math.round(VIDEO_MAX_SECONDS / 60)} minutes. It prints
            as a QR code they scan with their phone to watch. You choose where the code prints: on
            the front of the box, or inside with your message.
          </p>
        ),
      },
      {
        q: "Who can watch my video, and how long do you keep it?",
        a: (
          <>
            <p>
              Anyone who scans the code, or has its link, can watch the video. Only include what
              you are happy for the recipient and the people around them to see.
            </p>
            <p>
              We keep a video message for 13 months from the day you upload it. After that the
              code shows a short note that the video message has ended.
            </p>
          </>
        ),
      },
    ],
  },
  {
    title: "Delivery",
    items: [
      {
        q: "When will my order arrive?",
        a: (
          <p>
            You choose. Pick the delivery date on the Delivery step. The price you see includes
            delivery, and the arrival date is shown before you pay.
          </p>
        ),
      },
      {
        q: "What is the guaranteed delivery date?",
        a: (
          <p>
            An option on the Delivery step, when it is offered for your date. Your piñata arrives
            on the date you picked. In the rare event it doesn&apos;t: one business day off, you
            get 100% of your shipping back; two business days off, 50% off the price of your
            Piñatagram; more than two business days off, 100% off. It can&apos;t be added once
            the order has shipped.
          </p>
        ),
      },
      {
        q: "Can I send Piñatagrams to different addresses?",
        a: (
          <p>
            Yes. Each piñata you build has its own recipient, delivery date and message, so add as
            many as you like to your cart. Piñatas going to different addresses are paid for as
            separate orders at checkout, one per address.
          </p>
        ),
      },
      {
        q: "Whose address and email do I enter?",
        a: (
          <p>
            On the Delivery step, enter the address of the person getting the gift. At checkout,
            enter your own email and billing details, so the order confirmation and tracking
            number come to you and the surprise isn&apos;t spoiled.
          </p>
        ),
      },
      {
        q: "Can I ship outside the U.S.?",
        a: <p>Not yet. We ship within the United States only. We hope to offer more one day.</p>,
      },
      {
        q: "How are Piñatagrams shipped?",
        a: (
          <p>
            Every Piñatagram travels in our custom shipping box, which shows off the piñata and
            protects it on the way.
          </p>
        ),
      },
      {
        q: "How can I track my order?",
        a: (
          <p>
            We email you a tracking number when your order ships. If your package seems lost or is
            late, email <Support />.
          </p>
        ),
      },
    ],
  },
  {
    title: "Changes, problems and refunds",
    items: [
      {
        q: "I entered the wrong shipping address. Can I change it?",
        a: (
          <p>
            Email <Support /> as quickly as you can with your order number, your full name, and
            the new name and address. We can change it until the order has been made and shipped,
            and not after.
          </p>
        ),
      },
      {
        q: "How do I cancel my order?",
        a: (
          <p>
            Email <Support /> and we will gladly cancel any order that has not been made and
            shipped yet. Once a Piñatagram is in transit we can&apos;t cancel or refund the
            delivery.
          </p>
        ),
      },
      {
        q: "What if the piñata arrives damaged?",
        a: (
          <p>
            These little guys are tough, but sometimes stuff happens. If the piñata itself is
            visibly damaged, send a photo and the details to <Support /> and we will do our best
            to make things right.
          </p>
        ),
      },
      {
        q: "When can I get a full refund?",
        a: (
          <>
            <p>We are happy to refund an order when:</p>
            <ul>
              <li>the package is lost in transit for more than 5 business days after the estimated delivery, or</li>
              <li>the Piñatagram is completely damaged.</li>
            </ul>
            <p>
              For damage, email <Support /> within 3 days of delivery with your order number and
              photos of the piñata and packaging. For a package that never arrived, email us 3
              business days after tracking stopped updating. Refunds are processed within 3
              business days of being granted.
            </p>
            <p>
              A Piñatagram is made to order, so we can&apos;t refund one that went to an address
              that was entered incorrectly, but we will help send a replacement at a discount. The
              full policy is in our{" "}
              <a href="https://www.pinatagrams.com/policies/refund-policy">Refund Policy</a>.
            </p>
          </>
        ),
      },
    ],
  },
];

export default function FaqPage() {
  return (
    <main className="legal-page faq-page">
      <h1>FAQ</h1>
      <p className="note">
        How to build and send a Piñatagram. Can&apos;t find your answer? Email <Support />.
      </p>
      {SECTIONS.map((section) => (
        <section key={section.title}>
          <h2>{section.title}</h2>
          {section.items.map((item) => (
            <details key={item.q}>
              <summary>{item.q}</summary>
              <div className="faq-answer">{item.a}</div>
            </details>
          ))}
        </section>
      ))}
      <p className="faq-back">
        <a href="/design">Build a Piñatagram</a>
      </p>
    </main>
  );
}
