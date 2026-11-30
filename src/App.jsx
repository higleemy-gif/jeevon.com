import { useCallback, useState } from 'react'
import Header from './components/Header'
import Hero from './components/Hero'
import Products from './components/Products'
import Benefits from './components/Benefits'
import Team from './components/Team'
import Footer from './components/Footer'
import { useProducts } from './hooks/useProducts'

export default function App() {
  const { products, loading } = useProducts()

  // Which card shows the "Selected" badge.
  //
  // This used to be shared state between the grid and the on-page order form.
  // The order form has been taken off the home page, so for now the selection
  // is purely a visual highlight on the card.
  const [selectedProductName, setSelectedProductName] = useState('')

  /** Fired by a product card: remember which product was picked. */
  const handleSelectProduct = useCallback((product) => {
    setSelectedProductName(product.name)
  }, [])

  return (
    <>
      {/* Skip link: first tab stop, visible only when focused */}
      <a
        href="#products"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[60] focus:rounded-full focus:bg-sage-600 focus:px-5 focus:py-3 focus:text-sm focus:font-semibold focus:text-ivory"
      >
        Skip to products
      </a>

      <Header />

      <main>
        <Hero />

        <Products
          products={products}
          loading={loading}
          selectedProductName={selectedProductName}
          onSelectProduct={handleSelectProduct}
        />

        <Benefits />

        <Team />
      </main>

      <Footer />
    </>
  )
}
