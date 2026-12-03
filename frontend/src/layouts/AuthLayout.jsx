import { Suspense, useEffect, useState } from "react";
import { CalendarDays, ShieldPlus, Users } from "lucide-react";
import PageFallback from "../components/PageFallback";
import ErrorBoundary from "../components/ErrorBoundary";
import { Link, Outlet, useLocation } from "react-router-dom";
import loginHero from "../assets/login-hero.jpg";
import registerHero from "../assets/register-hero.jpg";
import BrandMark from "../components/BrandMark";

// What the brand panel says on each signed-out page. `size` is the photo's
// intrinsic size, so the browser reserves its box before the file arrives.
const HEROES = {
  login: {
    title: ["Better Care.", "Smarter Tomorrow."],
    lead: "A modern healthcare management platform for patients, doctors and clinics.",
    image: loginHero,
    size: { width: 710, height: 768 },
  },
  register: {
    title: ["Your Health.", "Our Priority."],
    lead: "Connecting patients, doctors and clinics for a healthier tomorrow.",
    image: registerHero,
    size: { width: 711, height: 1058 },
    benefits: [
      { icon: Users, title: "Trusted Doctors", text: "Find the right specialist" },
      { icon: CalendarDays, title: "Easy Appointments", text: "Book in minutes" },
      { icon: ShieldPlus, title: "Better Care", text: "For you and your family" },
    ],
  },
};

// The pages that show the create-account panel; every other signed-out page shows sign-in's.
const REGISTER_PAGES = ["/register", "/terms", "/privacy", "/ai-disclaimer"];
// The hero panel is shown from this width (index.css hides it below).
const WIDE = "(min-width: 901px)";
// A 1x1 transparent GIF: what phones "load" instead of the hidden photo.
const NOTHING = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const variantOf = (pathname) =>
  REGISTER_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`)) ? "register" : "login";

/**
 * The hero photo. Decorative (alt=""): it adds atmosphere, not information.
 * Loaded eagerly at high priority on wide screens, where it is the main
 * visual; phones never download it (the panel is hidden there). If it fails,
 * the panel keeps its size and background and the text stays readable: no
 * broken-image icon, and the failure is logged for diagnosis.
 */
function HeroImage({ variant }) {
  const hero = HEROES[variant];
  const [failed, setFailed] = useState(null);
  // Fetch the other panel's photo once this page is idle, so moving between
  // sign-in and create account shows it at once (from the cache, not twice).
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia?.(WIDE).matches) return;
    const other = HEROES[variant === "login" ? "register" : "login"].image;
    const warm = () => {
      const img = new Image();
      img.src = other;
    };
    const idle = window.requestIdleCallback ? window.requestIdleCallback(warm, { timeout: 4000 }) : setTimeout(warm, 2000);
    return () => (window.cancelIdleCallback && window.requestIdleCallback ? window.cancelIdleCallback(idle) : clearTimeout(idle));
  }, [variant]);
  if (failed === hero.image) return null;
  return (
    <picture>
      <source media="(max-width: 900px)" srcSet={NOTHING} />
      <img
        src={hero.image}
        width={hero.size.width}
        height={hero.size.height}
        alt=""
        loading="eager"
        decoding="async"
        fetchPriority="high"
        onError={() => {
          console.warn("auth_hero_image_failed", { variant, src: hero.image });
          setFailed(hero.image);
        }}
      />
    </picture>
  );
}

/**
 * Full-screen layout for the signed-out pages: brand message and photo on the
 * left, the page's card on the right. On small screens only the card is shown.
 *
 * One layout for every signed-out page (App.jsx), so moving between sign-in
 * and create account keeps it mounted; the panel follows the URL. `variant`
 * forces one panel (tests).
 */
export default function AuthLayout({ variant: forced }) {
  const { pathname } = useLocation();
  const variant = forced ?? variantOf(pathname);
  const hero = HEROES[variant];
  return (
    <div className={`auth auth-${variant}`}>
      <aside className={`auth-hero auth-hero-${variant}`}>
        <HeroImage key={variant} variant={variant} />
        <div className="auth-hero-text">
          <p className="eyebrow">Clinic AI Assistant</p>
          <h1>
            {hero.title[0]}
            <br />
            {hero.title[1]}
          </h1>
          <p className="lead">{hero.lead}</p>
          {hero.benefits && (
            <ul className="auth-benefits">
              {hero.benefits.map(({ icon: Icon, title, text }) => (
                <li key={title}>
                  <span className="tile">
                    <Icon size={20} aria-hidden="true" />
                  </span>
                  <span>
                    <strong>{title}</strong>
                    <small>{text}</small>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
      <main className="auth-panel">
        <div className="auth-card">
          <Link to="/doctors" className="auth-brand" aria-label="Clinic AI Assistant home">
            <BrandMark size={56} />
            <span>
              Clinic AI
              <br />
              Assistant
            </span>
          </Link>
          <ErrorBoundary resetKey={pathname}>
            <Suspense fallback={<PageFallback />}>
              <Outlet />
            </Suspense>
          </ErrorBoundary>
        </div>
      </main>
    </div>
  );
}
