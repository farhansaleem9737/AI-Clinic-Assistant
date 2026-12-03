import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import AuthLayout from "./AuthLayout";

// One layout route for every signed-out page, as in App.jsx.
function renderAuth(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<AuthLayout />}>
          <Route path="/login" element={<Link to="/register">Create account</Link>} />
          <Route path="/register" element={<Link to="/login">Sign in</Link>} />
          <Route path="/privacy" element={<p>Privacy</p>} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}
const heroImage = (container) => container.querySelector(".auth-hero img");

afterEach(() => vi.restoreAllMocks());

describe("AuthLayout hero (D135)", () => {
  it("shows the panel for the page from the URL", () => {
    const { container, unmount } = renderAuth("/privacy");
    expect(container.querySelector(".auth.auth-register")).not.toBeNull();
    unmount();
    renderAuth("/login");
    expect(screen.getByRole("heading", { name: /Better Care\.\s*Smarter Tomorrow\./ })).toBeInTheDocument();
  });

  it("reserves the photo's size, loads it eagerly, and skips it on phones", () => {
    const { container } = renderAuth("/login");
    const img = heroImage(container);
    expect(img).toHaveAttribute("width", "710");
    expect(img).toHaveAttribute("height", "768");
    expect(img).toHaveAttribute("loading", "eager");
    expect(img).toHaveAttribute("fetchpriority", "high");
    expect(img).toHaveAttribute("alt", "");
    const phone = container.querySelector(".auth-hero picture source");
    expect(phone).toHaveAttribute("media", "(max-width: 900px)");
  });

  it("keeps the same layout when moving between sign-in and create account", async () => {
    const user = userEvent.setup();
    const { container } = renderAuth("/login");
    const layout = container.querySelector(".auth");
    await user.click(screen.getByRole("link", { name: "Create account" }));
    expect(container.querySelector(".auth")).toBe(layout); // not remounted
    expect(layout).toHaveClass("auth-register");
    expect(heroImage(container)).toHaveAttribute("height", "1058");
    await user.click(screen.getByRole("link", { name: "Sign in" }));
    expect(container.querySelector(".auth")).toBe(layout);
  });

  it("a photo that fails to load leaves the panel and its text, with no broken image", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { container } = renderAuth("/login");
    fireEvent.error(heroImage(container));
    expect(heroImage(container)).toBeNull();
    expect(container.querySelector(".auth-hero")).not.toBeNull();
    expect(screen.getByRole("heading", { name: /Better Care/ })).toBeInTheDocument();
    expect(warn).toHaveBeenCalledWith("auth_hero_image_failed", expect.objectContaining({ variant: "login" }));
  });
});
