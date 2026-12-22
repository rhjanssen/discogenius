import { render, screen } from "@testing-library/react";
import { FluentProvider, webLightTheme } from "@fluentui/react-components";
import { afterEach, expect, it, vi } from "vitest";

import { CardCarousel, CardGrid } from "./CardCollection";

afterEach(() => { Reflect.deleteProperty(HTMLElement.prototype, "clientWidth"); });

const albums = Array.from({ length: 3_000 }, (_, index) => `Album ${index}`);

it.each([["grid", CardGrid], ["carousel", CardCarousel]] as const)(
  "a %s of thousands of cards mounts only the ones in view",
  (_name, Collection) => {
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 1_000 });
    const renderCard = vi.fn((album: string) => <article key={album}>{album}</article>);
    render(<FluentProvider theme={webLightTheme}><Collection items={albums} renderCard={renderCard} /></FluentProvider>);
    expect(screen.getByText("Album 0")).toBeInTheDocument();
    expect(screen.getAllByRole("article").length).toBeLessThan(40);
    expect(screen.queryByText("Album 2999")).toBeNull();
  },
);
