import ProductCard from './ProductCard'
import Reveal from './Reveal'

/** Placeholder cards shown while the Supabase query is in flight. */
function SkeletonCard() {
  return (
    <div className="overflow-hidden rounded-3xl border border-sand/80 bg-ivory shadow-soft">
      <div className="aspect-square animate-pulse bg-cream" />
      <div className="space-y-3 p-6">
        <div className="h-5 w-2/3 animate-pulse rounded-full bg-cream" />
        <div className="h-3 w-full animate-pulse rounded-full bg-cream" />
        <div className="h-3 w-4/5 animate-pulse rounded-full bg-cream" />
        <div className="mt-4 h-10 w-full animate-pulse rounded-full bg-cream" />
      </div>
    </div>
  )
}

/** How many placeholder cards to show while loading; matches the current catalogue. */
const SKELETON_COUNT = 2

/**
 * Responsive product grid: 1 column on mobile, 2 on tablet, 3 on desktop.
 * With fewer than three products the grid stays at two centred columns, so the
 * desktop layout does not leave an empty third column.
 *
 * @param {object} props
 * @param {Array} props.products
 * @param {boolean} props.loading
 * @param {string|null} props.selectedProductName
 * @param {(product: object) => void} props.onSelectProduct
 */
export default function Products({ products, loading, selectedProductName, onSelectProduct }) {
  const cardCount = loading ? SKELETON_COUNT : products.length
  const columns =
    cardCount < 3 ? 'mx-auto max-w-4xl sm:grid-cols-2' : 'sm:grid-cols-2 lg:grid-cols-3'

  return (
    <section id="products" className="scroll-mt-32 border-t border-sand/60 bg-cream/40 py-20 sm:py-24">
      <div className="container-page">
        {/* Section header */}
        <div className="mx-auto max-w-2xl text-center">
          <Reveal
            as="p"
            className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase"
          >
            The range
          </Reveal>
          <Reveal as="h2" delay={60} className="mt-4 text-4xl sm:text-5xl">
            Everything in one calm routine
          </Reveal>
          <Reveal as="p" delay={120} className="mt-4 text-lg leading-relaxed text-ink-soft">
            Raymond suits for every occasion, and a grocery kit that stocks the family kitchen.
          </Reveal>
        </div>

        {/* Grid */}
        <div className={`mt-12 grid gap-6 sm:mt-14 lg:gap-8 ${columns}`}>
          {loading
            ? Array.from({ length: SKELETON_COUNT }, (_, i) => <SkeletonCard key={i} />)
            : products.map((product, index) => (
                <Reveal key={product.id ?? product.name} delay={(index % 3) * 90} className="h-full">
                  <ProductCard
                    product={product}
                    index={index}
                    isSelected={selectedProductName === product.name}
                    onSelect={onSelectProduct}
                  />
                </Reveal>
              ))}
        </div>
      </div>
    </section>
  )
}
