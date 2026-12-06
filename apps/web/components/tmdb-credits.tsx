"use client";

import { useLayoutEffect, useRef, useState } from "react";

export function TmdbCredits({ id, className }: { id: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (open) heading.current?.focus();
  }, [open]);
  return (
    <footer className={className}>
      <a href={`#${id}`} aria-controls={id} aria-expanded={open} onClick={(event) => {
        event.preventDefault();
        setOpen(!open);
      }}>TMDB Credits</a>
      <section id={id} aria-labelledby={`${id}-heading`} hidden={!open}>
        <h3 id={`${id}-heading`} ref={heading} tabIndex={-1}>Credits</h3>
        {open && <a href="https://www.themoviedb.org" target="_blank" rel="noreferrer">
          <img src="/credits/tmdb.svg" alt="The Movie Database (TMDB)" width="100" height="13" />
        </a>}
        <p>This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
      </section>
    </footer>
  );
}
