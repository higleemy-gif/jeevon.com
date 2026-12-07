import Reveal from './Reveal'

/**
 * The team, in display order.
 *
 * Photos live in /public/team and are referenced by absolute URL, the same way
 * the logo is (see Header.jsx). `width`/`height` are the files' intrinsic pixel
 * sizes — they let the browser reserve the right box before the image arrives,
 * which stops the cards from jumping as you scroll past.
 *
 * `role` is optional: leave it empty and the card simply renders the name.
 * Fill it in when you want a title under someone's photo.
 */
const TEAM = [
  {
    name: 'Rajesh Bidika',
    role: 'CEO',
    photo: '/team/rajesh-bidika.jpg',
    width: 1080,
    height: 1503,
  },
  {
    name: 'Lingaraj Sikha',
    role: 'Management Head',
    photo: '/team/lingaraj-sikha.jpg',
    width: 1254,
    height: 1117,
  },
  {
    name: 'Gopala Bibhor',
    role: 'Operation Head',
    photo: '/team/gopala-bibhor.jpg',
    width: 1254,
    height: 1254,
  },
  {
    name: 'Naik Takri',
    role: 'Advisor',
    photo: '/team/naik-takri.jpg',
    width: 1149,
    height: 1368,
  },
]

/**
 * "The people behind Jeevon" — portraits and names of the team.
 *
 * Sits on a soft sage band so it reads as its own block against the ivory
 * "why us" section above it and the dark footer below.
 */
export default function Team() {
  return (
    <section
      id="team"
      className="scroll-mt-32 border-t border-sand/60 bg-sage-50/60 py-20 sm:py-24"
    >
      <div className="container-page">
        {/* Section header */}
        <div className="mx-auto max-w-2xl text-center">
          <Reveal
            as="p"
            className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase"
          >
            Our team
          </Reveal>
          <Reveal as="h2" delay={60} className="mt-4 text-4xl sm:text-5xl">
            The people behind Jeevon
          </Reveal>
          <Reveal as="p" delay={120} className="mt-4 text-lg leading-relaxed text-ink-soft">
            There are real people on the other end of every order, and we would rather you knew
            who they are.
          </Reveal>
        </div>

        {/* Portraits — one up, two from `sm` (a 2×2 grid), all four in a row
            from `lg`. Capped at max-w-5xl so the cards never stretch wide
            enough to turn the square crops into billboards. */}
        <ul className="mx-auto mt-12 grid max-w-5xl gap-6 sm:mt-14 sm:grid-cols-2 sm:gap-8 lg:grid-cols-4">
          {TEAM.map(({ name, role, photo, width, height }, index) => (
            <Reveal
              as="li"
              key={name}
              delay={index * 90}
              className="group overflow-hidden rounded-3xl border border-sand/80 bg-ivory shadow-soft transition-all duration-300 hover:-translate-y-1 hover:border-sage-200 hover:shadow-lift"
            >
              {/* Fixed square frame. The source photos are portrait and of
                  differing proportions, so `object-cover` + `object-top` crops
                  them to a common shape while keeping the head in frame. */}
              <div className="relative aspect-square overflow-hidden bg-cream">
                <img
                  src={photo}
                  alt={name}
                  width={width}
                  height={height}
                  loading="lazy"
                  decoding="async"
                  className="size-full object-cover object-top transition-transform duration-500 group-hover:scale-[1.03]"
                />
                {/* Softens the hard studio backdrop into the card below it. */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-1/4 bg-gradient-to-t from-ivory/70 to-transparent"
                />
              </div>

              <div className="p-6 text-center">
                <h3 className="text-xl">{name}</h3>
                {/* Same tracked-uppercase label used for section eyebrows, so a
                    title reads as a title and never competes with the name. */}
                {role && (
                  <p className="mt-2 text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
                    {role}
                  </p>
                )}
              </div>
            </Reveal>
          ))}
        </ul>
      </div>
    </section>
  )
}
