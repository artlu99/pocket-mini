/**
 * "14:32", in this server's own time zone (the mini sits in the same room as the phone). The format
 * is fixed: with the default locale the same instant came out as "02:32 PM" on an en-US machine.
 */
export const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
