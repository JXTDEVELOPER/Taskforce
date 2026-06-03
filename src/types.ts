export interface Task {
  id: string;
  userId: string;
  title: string;
  description?: string;
  dueDate?: string; // ISO String (e.g. 2026-06-03T15:30:00.000Z) or YYYY-MM-DD
  completed: boolean;
  googleEventId?: string | null;
  meetLink?: string | null;
  googleTaskId?: string | null;
  createdAt: any; // Timestamp or Date
  updatedAt: any; // Timestamp or Date
}

export interface UserProfile {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}
