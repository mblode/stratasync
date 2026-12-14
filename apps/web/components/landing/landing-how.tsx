"use client";

import { motion, useInView } from "motion/react";
import { useRef } from "react";

import { howItWorks } from "@/lib/config";
import { EASE_ENTER, useMotionTiming } from "@/lib/motion";

const howPillars = [
  {
    body: "Every query reads a local IndexedDB replica. No spinners, no round-trips, no loading states to design.",
    title: "Reads from the device",
  },
  {
    body: "Edits apply in memory at once and wait in a durable outbox until the server confirms them, however long that takes.",
    title: "Writes queue offline",
  },
  {
    body: "The server gives every change a syncId. Each tab, device and client replays the same ordered log and lands on the same state.",
    title: "One ordered log",
  },
];

export const LandingHow = () => {
  const sectionRef = useRef<HTMLElement>(null);
  const isInView = useInView(sectionRef, { amount: 0.15, once: true });
  const { del, dur } = useMotionTiming();

  return (
    <section ref={sectionRef} className="py-24 md:py-32">
      <div className="container-wrapper">
        <div className="mx-auto max-w-4xl space-y-10">
          <motion.h2
            className="mx-auto max-w-xl text-balance text-center font-sans text-3xl font-medium tracking-tight md:text-4xl"
            initial={{ opacity: 0, y: 12 }}
            animate={isInView ? { opacity: 1, y: 0 } : { opacity: 0, y: 12 }}
            transition={{ duration: dur(500), ease: EASE_ENTER }}
          >
            Strata Sync keeps the app working
          </motion.h2>

          <div className="grid grid-cols-1 gap-8 md:grid-cols-3">
            {howPillars.map((item, i) => (
              <motion.div
                key={item.title}
                className="space-y-2"
                initial={{ opacity: 0, y: 16 }}
                animate={
                  isInView ? { opacity: 1, y: 0 } : { opacity: 0, y: 16 }
                }
                transition={{
                  delay: del(150 + i * 50),
                  duration: dur(500),
                  ease: EASE_ENTER,
                }}
              >
                <h3 className="font-sans text-base font-semibold">
                  {item.title}
                </h3>
                <p className="text-sm text-muted-foreground">{item.body}</p>
              </motion.div>
            ))}
          </div>

          {/*
            These three cards state the claims; `/how-it-works` is where a
            reader can operate the mechanism behind them.
          */}
          <motion.p
            className="text-center text-sm text-muted-foreground"
            initial={{ opacity: 0 }}
            animate={isInView ? { opacity: 1 } : { opacity: 0 }}
            transition={{
              delay: del(300),
              duration: dur(500),
              ease: EASE_ENTER,
            }}
          >
            <a className="underline underline-offset-4" href={howItWorks.url}>
              See how it works
            </a>
            , built up one idea at a time in figures you can operate.
          </motion.p>
        </div>
      </div>
    </section>
  );
};
