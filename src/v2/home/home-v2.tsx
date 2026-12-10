import Image from "next/image";
import Link from "next/link";
import { redirect } from "next/navigation";
import { formatYmd, resolveDeliveryConfig } from "@/lib/delivery";
import {
  formatCents,
  getCatalog,
  getReviews,
  resolveBuilderPricing,
  resolveHubGraphics,
  type HubReview,
} from "@/lib/hub";
import { cdnThumb } from "@/lib/library-data";
import { priceForVariant, resolveVariantProfile } from "@/lib/variant";
import VariantBoot from "@/app/variant-boot";
import HubDown from "../chrome/hub-down";
import PendingBanner from "../chrome/pending-banner";
import { bestSellers, libraryCount, occasionStrips } from "../lib/catalog-server";
import { cutoffTonight, orderDeadline, soonest } from "../lib/dates";
import { b2cPrice, requestContext, trustFrom } from "../lib/server";
import { clipText, PINATA_HEIGHT_IN, scopeText } from "../lib/text";
import { ButtonLink, ChipLink } from "../ui/controls";
import { Check, ChevronRight, Photo, Star, Tag, Truck, Users } from "../ui/icons";
import { CORPORATE_URL } from "@/lib/links";
import ReviewSlider from "./review-slider";
import OrderCountdown from "./order-countdown";
import StickyCta from "./sticky-cta";
import Stars from "../ui/stars";
import s from "./home.module.css";

/**
 * v2 home (builder2): promise first — soonest arrival, the delivered price
 * and the rating sit above the headline, before any effort; an inline hero
 * replaces the v1 landing overlay. Everything links INTO the four-step flow
 * with a preset (occasion / design / body), resolved there server-side.
 * Same hub data as v1's home: catalog, price, reviews.
 */
/** "$50" for whole dollars, "$49.99" otherwise. */
function dollars(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : formatCents(cents);
}

export default async function HomeV2({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const variantParam = Array.isArray(searchParams.variant)
    ? searchParams.variant[0]
    : searchParams.variant;
  const { host, previewVariant } = await requestContext(variantParam);

  // All three hub reads start together: the page waits for the slowest
  // answer, never their sum. (Neither of these two ever rejects.)
  const extras = Promise.all([
    b2cPrice(),
    // Extra headroom so the strip still finds 4 five-star-or-verified cards
    // after filtering; null on any hiccup → the review UI is simply absent.
    getReviews({ limit: 60 }),
  ]);
  let catalog;
  try {
    catalog = await getCatalog({ host, previewVariant });
  } catch {
    return <HubDown />;
  }
  const [basePrice, reviews] = await extras;

  const variant = resolveVariantProfile(catalog.variant);
  // An all-in storefront's one delivered price lays over the price book.
  const price = priceForVariant(basePrice, variant);
  const allIn = !!variant.flatPrice;
  // TEST 2026-11-06: the pre-Nov-4 landing layout (Send the party!, designs
  // up top, no countdown) with the all-in $50 price in its chips. Builder
  // starts fell from ~40% to ~26% of sessions after the all-in landing went
  // live; this isolates the layout from the price. Flip back to `allIn` to
  // restore the all-in landing.
  const allInLayout = false as boolean;
  // A storefront without a landing (a client store whose own site already
  // made the pitch, e.g. froggle) opens straight on the builder — never on
  // the generic Piñatagrams home. The query (UTMs, a discount) rides along.
  if (!variant.showLanding) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(searchParams)) {
      for (const one of [v].flat()) if (one != null) q.append(k, one);
    }
    redirect(q.size ? `/design?${q}` : "/design");
  }
  const pricing = resolveBuilderPricing(catalog.pricing);
  const deliveryCfg = resolveDeliveryConfig(catalog.delivery);
  const tiered = variant.pricing === "tiered";
  // page.tsx's rule, verbatim: tiered = "From" the Classic (included) +
  // the cheapest carrier; flat = the ONE all-in delivered price.
  const priceCents = price
    ? tiered
      ? price.unitPriceCents +
        (variant.carriers.includes("usps")
          ? Math.min(price.shipPerUnitCents, pricing.uspsShipPerUnitCents)
          : price.shipPerUnitCents)
      : price.unitDeliveredCents
    : null;
  const priceText =
    priceCents !== null
      ? allIn
        ? `${dollars(priceCents)} flat, delivered`
        : `${tiered ? "From " : ""}${formatCents(priceCents)} delivered`
      : null;
  // The all-in pitch's optional extra (Double Candy), at this storefront's price.
  const extra = allIn ? (catalog.addons ?? []).find((a) => a.id === "double-candy") : undefined;

  // The headline promise stays FedEx (the guaranteed day) even where USPS is
  // offered; "order by midnight" only when tonight really is the cutoff.
  const arrive = formatYmd(soonest(deliveryCfg, "fedex"));
  const promise = cutoffTonight(deliveryCfg, "fedex")
    ? `Order by midnight CT — arrives ${arrive}`
    : `Arrives as soon as ${arrive}`;
  const trust = trustFrom(reviews);

  const styles = catalog.bodyStyles.filter((b) => b.inStock);
  const hero = (catalog.landing?.images ?? []).find((i) => i.url);
  const heroFallback = styles.find((b) => b.boxImageUrl);

  // Best sellers this storefront actually sells, in sales order; occasion
  // chips only where the storefront has designs for them.
  const best = bestSellers(variant, 8);
  const designCount = libraryCount(variant, resolveHubGraphics(catalog.hubGraphics));
  const occasions = occasionStrips(variant);
  const hasPhoto = (r: HubReview) => (r.media ?? []).some((m) => m.kind === "photo" && m.url);
  const goodReviews = reviews ? reviews.reviews.filter((r) => r.rating === 5 || r.verified) : [];
  // All-in landing: a swipeable row, best first — a photo, then a word on
  // timing (the dated-gift fear), verified, not incentivized. Most people
  // see only the first two or three cards, so the order is the point.
  const score = (r: HubReview) =>
    (hasPhoto(r) ? 8 : 0) +
    (/on time|on the day|right day|as scheduled|arrived|delivered/i.test(r.body) ? 3 : 0) +
    (r.verified ? 2 : 0) +
    (r.incentivized ? 0 : 1) -
    // a five-star with a caveat ("however…", "confusion") goes to the back
    (/however|unfortunately|disappoint|confus|late|damag|missing|broke|wrong/i.test(r.body) ? 10 : 0);
  const reviewPicks: HubReview[] = allInLayout
    ? goodReviews
        .map((r, i) => ({ r, i, k: score(r) }))
        .sort((a, b) => b.k - a.k || a.i - b.i)
        .slice(0, 10)
        .map((x) => x.r)
    : goodReviews.slice(0, 4);
  // The hero's strip of real delivery photos (verified, five-star, with a photo).
  const heroPhotos = allInLayout
    ? goodReviews
        .filter((r) => r.rating === 5 && hasPhoto(r))
        .slice(0, 4)
        .map((r) => ({ id: r.id, name: r.name, url: r.media.find((m) => m.kind === "photo" && m.url)!.url }))
    : [];
  const deliveredText = priceCents !== null ? `${dollars(priceCents)} delivered` : null;
  const freeShip = variant.flatPrice?.shipCents === 0;
  const pitch =
    variant.landingLines?.[0] ??
    (allInLayout && priceCents !== null
      ? `One price, everything included. ${dollars(priceCents)} sends a ${PINATA_HEIGHT_IN}-inch piñata packed with goodies, with your design on the box and your message inside, delivered straight to their door.`
      : `${PINATA_HEIGHT_IN === 11 || PINATA_HEIGHT_IN === 8 || PINATA_HEIGHT_IN === 18 ? "An" : "A"} ${PINATA_HEIGHT_IN}-inch piñata packed with goodies, your design on the box and your message on the inside flap delivered straight to their door.`);

  // The reviews (a swipe row on all-in storefronts, right under the hero
  // there — on a phone it would otherwise sit below every piñata style).
  const reviewsSection =
    reviews && reviewPicks.length > 0 ? (
        <section className={s.section} aria-labelledby="home-reviews">
          <div className={s.sectionHead}>
            <h2 id="home-reviews" className={s.h2}>
              What senders say
            </h2>
            <p className={s.agg}>
              <Stars rating={reviews.aggregate.rating} />
              <span>
                <strong>{reviews.aggregate.rating.toFixed(1)}</strong> ·{" "}
                {reviews.aggregate.count.toLocaleString("en-US")} reviews
              </span>
              {/* brand-pooled rating — the scope label stays with the number */}
              <span className={s.scope}>{reviews.scope.label}</span>
            </p>
          </div>
          {allInLayout ? (
            <ReviewSlider label="Customer reviews">
              {reviewPicks.map((r) => {
                const photo = (r.media ?? []).find((m) => m.kind === "photo" && m.url);
                return (
                  <li key={r.id} className={s.slide}>
                    {photo && (
                      <Image
                        className={s.slidePhoto}
                        src={photo.url}
                        alt={`Customer photo from ${r.name}`}
                        width={560}
                        height={420}
                        sizes="(min-width: 1024px) 280px, 76vw"
                      />
                    )}
                    <div className={s.slideBody}>
                      <div className={s.reviewTop}>
                        <Stars rating={r.rating} size={15} />
                        <span className={s.srOnly}>{r.rating} out of 5 stars</span>
                        {r.verified && <span className={s.reviewBadge}>Verified buyer</span>}
                      </div>
                      {r.title && <p className={s.reviewTitle}>{r.title}</p>}
                      {/* user-generated: JSX-escaped text only */}
                      <p className={s.reviewBody}>{clipText(r.body, photo ? 150 : 260)}</p>
                      <p className={s.reviewFoot}>
                        <span>{r.name}</span>
                        {/* FTC disclosure — visible wherever an incentivized
                            review renders */}
                        {r.incentivized && (
                          <span className={s.rewardBadge}>Received a reward for this review</span>
                        )}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ReviewSlider>
          ) : (
          <ul className={s.reviews}>
            {reviewPicks.map((r) => {
              const photo = (r.media ?? []).find((m) => m.kind === "photo" && m.url);
              return (
                <li key={r.id} className={s.review}>
                  <div className={s.reviewTop}>
                    <Stars rating={r.rating} size={15} />
                    <span className={s.srOnly}>{r.rating} out of 5 stars</span>
                    {r.verified && <span className={s.reviewBadge}>Verified buyer</span>}
                  </div>
                  <div className={s.reviewMain}>
                    {photo && (
                      <Image
                        className={s.reviewPhoto}
                        src={photo.url}
                        alt={`Customer photo from ${r.name}`}
                        width={112}
                        height={112}
                        sizes="56px"
                      />
                    )}
                    <div>
                      {r.title && <p className={s.reviewTitle}>{r.title}</p>}
                      {/* user-generated: JSX-escaped text only */}
                      <p className={s.reviewBody}>{clipText(r.body)}</p>
                    </div>
                  </div>
                  <p className={s.reviewFoot}>
                    <span>{r.name}</span>
                    {/* FTC disclosure — visible wherever an incentivized
                        review renders */}
                    {r.incentivized && (
                      <span className={s.rewardBadge}>Received a reward for this review</span>
                    )}
                  </p>
                </li>
              );
            })}
          </ul>
          )}
          <p>
            <Link className={s.more} href="/reviews">
              See all {reviews.aggregate.count.toLocaleString("en-US")} reviews
              <ChevronRight size={18} />
            </Link>
          </p>
        </section>
    ) : null;

  return (
    <main className={`${s.home}${allInLayout ? ` ${s.homeAllIn}` : ""}`}>
      {/* Remembers a non-production ?variant= preview for client surfaces
          and flags unresolved hosts loudly. Renders nothing. */}
      <VariantBoot
        variantName={variant.name}
        resolvedVia={variant.resolvedVia}
        preview={!!previewVariant}
      />
      <PendingBanner />

      {allInLayout ? (
        <section className={`${s.hero} ${s.heroAllIn}`} aria-labelledby="home-title">
          <div className={s.heroMedia}>
            {hero || heroFallback?.boxImageUrl ? (
              <Image
                src={hero ? hero.url : heroFallback!.boxImageUrl!}
                alt={hero ? hero.label || "A Piñatagram in its box" : `A ${heroFallback!.name} Piñatagram in its box`}
                width={1080}
                height={1080}
                sizes="(min-width: 1024px) 520px, 92vw"
                priority
                className={s.heroImg}
              />
            ) : null}
          </div>
          <div className={s.heroCopy}>
            <h1 id="home-title" className={s.title}>
              {/* Arbotek’s ñ needs its width set (see .enye) */}
              Mail them an actual{" "}
              <span className={s.word}>
                pi<span className={s.enye}>ñ</span>ata!
              </span>
            </h1>
            {deliveredText && (
              <p className={s.bigPrice}>
                <strong>{deliveredText}</strong>
                <span className={s.anchor}>Less than flower delivery, and they keep it</span>
              </p>
            )}
            <OrderCountdown cfg={deliveryCfg} initial={orderDeadline(deliveryCfg)} />
            <div className={s.ctaRow}>
              <ButtonLink id="home-cta" href="/design" size="lg">
                Send a Piñatagram
              </ButtonLink>
            </div>
            <div className={s.proof}>
              {reviews && reviews.aggregate.count > 0 && (
                <Link href="/reviews" className={s.proofRating}>
                  <Stars rating={reviews.aggregate.rating} size={16} />
                  <span>
                    <strong>{reviews.aggregate.rating.toFixed(1)}</strong> ·{" "}
                    {reviews.aggregate.count.toLocaleString("en-US")} reviews
                  </span>
                  {/* brand-pooled rating — the scope label stays with the number */}
                  <span className={s.scope}>{reviews.scope.label}</span>
                </Link>
              )}
              <p className={s.proofLine}>
                <Check size={16} /> Lost or damaged on the way? We send a replacement, free.
              </p>
              <p className={s.proofLine}>
                <Check size={16} /> Ships anywhere in the US
                {freeShip ? ", FedEx included" : ""}
              </p>
              <p className={s.pay}>Secure checkout · Apple Pay · all major cards</p>
            </div>
            {heroPhotos.length > 0 && (
              <div className={s.heroPhotos}>
                <ul aria-label="Photos from customers">
                  {heroPhotos.map((p) => (
                    <li key={p.id}>
                      <Image
                        src={p.url}
                        alt={`Customer photo from ${p.name}`}
                        width={144}
                        height={144}
                        sizes="72px"
                      />
                    </li>
                  ))}
                </ul>
                <span>Real deliveries from real customers</span>
              </div>
            )}
          </div>
        </section>
      ) : (
      <section className={s.hero} aria-labelledby="home-title">
        <div className={s.heroCopy}>
          <ul className={s.promise} aria-label="Delivery, price and rating">
            <li>
              <Truck size={18} />
              <span>{promise}</span>
            </li>
            {priceText && (
              <li>
                <Tag size={16} />
                <strong>{priceText}</strong>
              </li>
            )}
            {trust && (
              <li>
                <Star size={16} className={s.star} />
                <span>
                  {trust.rating.toFixed(1)} {scopeText(trust.label)}
                </span>
              </li>
            )}
          </ul>
          <h1 id="home-title" className={s.title}>
            Send the party!
          </h1>
          <p className={s.pitch}>{pitch}</p>
          <div className={s.ctaRow}>
            <ButtonLink href="/design" size="lg">
              Send a Piñatagram
            </ButtonLink>
          </div>
          {allInLayout ? (
            <>
              <p className={s.includedHead}>
                Everything included{priceCents !== null ? ` for ${dollars(priceCents)}` : ""}:
              </p>
              <ul className={`${s.assurances} ${s.included}`}>
                <li>
                  <Check size={16} /> A {PINATA_HEIGHT_IN}-inch piñata in the style you choose
                </li>
                <li>
                  <Check size={16} />{" "}
                  {variant.allowCustom
                    ? "Your design on the box: pick one of ours or make your own"
                    : "Your pick of designs on the box"}
                </li>
                <li>
                  <Check size={16} /> Your message printed on the inside flap
                </li>
                <li>
                  <Check size={16} /> Packed with candy, or treats if you prefer
                </li>
                <li>
                  <Check size={16} />{" "}
                  {variant.flatPrice?.shipCents === 0
                    ? "Free FedEx delivery, timed for the day you choose"
                    : "FedEx delivery on the day you choose"}
                </li>
              </ul>
              {extra && (
                <p className={s.includedNote}>
                  Want more? Make it {extra.label} for +{dollars(extra.priceCents)}.
                </p>
              )}
            </>
          ) : (
          <ul className={s.assurances}>
            <li>
              <Check size={16} /> Made to order, just for them
            </li>
            <li>
              <Check size={16} /> Choose your delivery date!
            </li>
          </ul>
          )}
        </div>
        <div className={s.heroMedia}>
          {hero ? (
            <Image
              src={hero.url}
              alt={hero.label || "A Piñatagram in its box"}
              width={1080}
              height={1080}
              sizes="(min-width: 1024px) 520px, 92vw"
              priority
              className={s.heroImg}
            />
          ) : heroFallback?.boxImageUrl ? (
            <Image
              src={heroFallback.boxImageUrl}
              alt={`A ${heroFallback.name} Piñatagram in its box`}
              width={1080}
              height={1080}
              sizes="(min-width: 1024px) 520px, 92vw"
              priority
              className={s.heroImg}
            />
          ) : null}
        </div>
      </section>
      )}

      {allInLayout && reviewsSection}

      {occasions.length > 0 && (
        <section className={s.section} aria-labelledby="home-occasions">
          <h2 id="home-occasions" className={s.h2}>
            What are you celebrating?
          </h2>
          <ul className={s.chips}>
            {occasions.map((o) => (
              <li key={o.id}>
                <ChipLink href={`/design?occasion=${o.id}`}>{o.label}</ChipLink>
              </li>
            ))}
          </ul>
        </section>
      )}

      {best.length > 0 && (
        <section className={s.section} aria-labelledby="home-best">
          <div className={s.sectionHead}>
            <h2 id="home-best" className={s.h2}>
              Best sellers
            </h2>
            <Link href="/design" className={s.more}>
              See all {designCount.toLocaleString("en-US")} designs
              <ChevronRight size={18} />
            </Link>
          </div>
          <ul className={s.designRow}>
            {best.map((g, i) => (
              <li key={g.design}>
                <Link href={`/design?design=${g.design}`} className={s.designTile}>
                  {/* Shopify CDN art, resized by the CDN itself (next/image
                      isn't configured for cdn.shopify.com). 2.05:1 label. */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={cdnThumb(g.art ?? g.thumb, 480) ?? ""}
                    alt={g.title}
                    width={480}
                    height={234}
                    loading={i < 2 ? "eager" : "lazy"}
                    decoding="async"
                  />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Their own photo on the box is the one thing no library design can
          do — and the home page never said it was possible. */}
      {variant.allowCustom && (
        <section className={s.custom} aria-labelledby="home-custom">
          <span className={s.customIcon} aria-hidden="true">
            <Photo size={30} />
          </span>
          <div>
            <h2 id="home-custom" className={s.customTitle}>
              Put their face on it
            </h2>
            <p className={s.customText}>
              Add your own photos and words — we print them on the front of the box.
              {/* only the one-price storefronts charge nothing extra for it */}
              {allIn ? " Same price, same delivery." : ""}
            </p>
          </div>
          <ButtonLink href="/design?make=photo" className={s.customBtn}>
            Use your photo
          </ButtonLink>
        </section>
      )}

      {styles.length > 0 && (
        <section className={s.section} aria-labelledby="home-bodies">
          <div className={s.sectionHead}>
            <h2 id="home-bodies" className={s.h2}>
              Choose your piñata
            </h2>
            {priceText && <p className={s.sectionNote}>{priceText}</p>}
          </div>
          <ul className={s.bodyGrid}>
            {styles.map((b) => (
              <li key={b.id}>
                <Link href={`/design?style=${b.id}`} className={s.bodyCard}>
                  <span className={s.bodyArt}>
                    <Image
                      src={b.cutoutUrl ?? `/pinatas/${b.id}.png`}
                      alt=""
                      width={400}
                      height={400}
                      sizes="(min-width: 1024px) 140px, 30vw"
                    />
                  </span>
                  <span className={s.bodyName}>{b.name}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!allInLayout && reviewsSection}

      {allInLayout ? (
        <>
          <section className={`${s.section} ${s.closing}`} aria-labelledby="home-closing">
            <h2 id="home-closing" className={s.closingTitle}>
              Send the party
            </h2>
            <p className={s.closingText}>
              {deliveredText ? `${deliveredText} · ` : ""}
              {promise}
            </p>
            <ButtonLink href="/design" size="lg">
              Send a Piñatagram
            </ButtonLink>
            <p className={s.corpLink}>
              Sending to a team or lots of people?{" "}
              <a href={CORPORATE_URL}>Corporate gifting</a>
            </p>
          </section>
          <StickyCta watchId="home-cta" price={deliveredText} arrive={arrive} />
        </>
      ) : (
      <section className={`${s.section} ${s.corporate}`} aria-labelledby="home-corp">
        <Users size={28} />
        <div>
          <h2 id="home-corp" className={s.h2}>
            Sending to a team or lots of people?
          </h2>
          <p className={s.corpText}>
            Corporate gifting has its own home: bulk pricing, one invoice, many addresses.
          </p>
        </div>
        <ButtonLink href={CORPORATE_URL} variant="secondary">
          Corporate gifting
        </ButtonLink>
      </section>
      )}
    </main>
  );
}
