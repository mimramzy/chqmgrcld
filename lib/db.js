import { neon } from '@neondatabase/serverless';
let s;
export const db = () => (s ||= neon(process.env.DATABASE_URL));
