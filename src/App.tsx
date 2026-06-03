import { useEffect, useState } from "react";
import { User } from "firebase/auth";
import {
  collection,
  onSnapshot,
  query,
  where,
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp,
} from "firebase/firestore";
import {
  db,
  initAuth,
  googleSignIn,
  logout,
  OperationType,
  handleFirestoreError,
} from "./lib/firebase";
import {
  createCalendarEvent,
  updateCalendarEvent,
  deleteCalendarEvent,
} from "./lib/calendar";
import { createMeetSpace } from "./lib/meet";
import { createGoogleTask, updateGoogleTask, deleteGoogleTask } from "./lib/tasks";
import { Task } from "./types";
import { GsiButton } from "./components/GsiButton";
import { TaskForm } from "./components/TaskForm";
import { TaskItem } from "./components/TaskItem";
import { LogOut, CalendarCheck2, LayoutList, RefreshCcw, AlertTriangle } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [authChecking, setAuthChecking] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncErrorMessage, setSyncErrorMessage] = useState<string | null>(null);
  const [taskToDelete, setTaskToDelete] = useState<Task | null>(null);

  // Load Auth state
  useEffect(() => {
    const unsubscribe = initAuth(
      (currentUser, accessToken) => {
        setUser(currentUser);
        setToken(accessToken);
        setAuthChecking(false);
      },
      () => {
        // Logged out or needs popup authorization
        setUser(null);
        setToken(null);
        setAuthChecking(false);
        setLoading(false);
      }
    );
    return () => unsubscribe();
  }, []);

  // Listen to Firestore tasks (Client-side sorted to avoid composite index requirements)
  useEffect(() => {
    if (!user) {
      setTasks([]);
      return;
    }

    setLoading(true);
    const q = query(collection(db, "tasks"), where("userId", "==", user.uid));

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const list: Task[] = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data();
          list.push({
            id: docSnap.id,
            userId: data.userId,
            title: data.title,
            description: data.description || "",
            dueDate: data.dueDate || undefined,
            completed: !!data.completed,
            googleEventId: data.googleEventId || null,
            createdAt: data.createdAt,
            updatedAt: data.updatedAt,
          });
        });
        setTasks(list);
        setLoading(false);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, "tasks");
        setLoading(false);
      }
    );

    return () => unsubscribe();
  }, [user]);

  // Handle Google OAuth Sign-in & Refresh Token
  const handleSignIn = async () => {
    setAuthChecking(true);
    try {
      const result = await googleSignIn();
      if (result) {
        setUser(result.user);
        setToken(result.accessToken);
      }
    } catch (err) {
      console.error("Sign in failed:", err);
    } finally {
      setAuthChecking(false);
    }
  };

  const handleSignOut = async () => {
    try {
      await logout();
      setUser(null);
      setToken(null);
    } catch (err) {
      console.error("Logout failed:", err);
    }
  };

  // Action: Add Task
  const handleAddTask = async (
    title: string,
    description: string,
    dueDate?: string,
    addMeet?: boolean,
    addGoogleTask?: boolean
  ) => {
    if (!user) return;
    setIsSyncing(true);
    setSyncErrorMessage(null);

    let googleEventId: string | null = null;
    let meetLink: string | null = null;
    let googleTaskId: string | null = null;
    const tempTaskId = `task-${Date.now()}`;

    // 1. Generate Google Meet Link if selected
    if (addMeet && token) {
      try {
        meetLink = await createMeetSpace(token);
      } catch (e: any) {
        console.error("Google Meet creation failed:", e);
        setSyncErrorMessage("Failed to generate Google Meet link. Storing task without meeting.");
      }
    }

    // 2. Sync to Google Tasks if selected and token exists
    if (addGoogleTask && token) {
      try {
        const dummyTaskForTasks: Task = {
          id: tempTaskId,
          userId: user.uid,
          title,
          description,
          dueDate,
          completed: false,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        googleTaskId = await createGoogleTask(dummyTaskForTasks, token);
      } catch (e: any) {
        console.error("Google Tasks Sync failed during creation:", e);
        setSyncErrorMessage("Google Tasks creation failed, task stored locally.");
      }
    }

    try {
      // 3. Sync immediately to Google Calendar if deadline matches and token exists
      if (dueDate && token) {
        const dummyTaskForCalendar: Task = {
          id: tempTaskId,
          userId: user.uid,
          title,
          description,
          dueDate,
          completed: false,
          meetLink,
          googleTaskId,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        googleEventId = await createCalendarEvent(dummyTaskForCalendar, token);
      }
    } catch (e: any) {
      console.error("Google Calendar Sync failed during creation:", e);
      setSyncErrorMessage("Initial calendar placement failed, task stored locally or in Tasks.");
    }

    try {
      // 4. Commit model to Firestore
      const taskDocRef = doc(db, "tasks", tempTaskId);
      await setDoc(taskDocRef, {
        id: tempTaskId,
        userId: user.uid,
        title,
        description: description || null,
        dueDate: dueDate || null,
        completed: false,
        googleEventId: googleEventId || null,
        meetLink: meetLink || null,
        googleTaskId: googleTaskId || null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `tasks/${tempTaskId}`);
    } finally {
      setIsSyncing(false);
    }
  };

  // Action: Generate Google Meet space for a task
  const handleCreateMeetSpace = async (task: Task) => {
    if (!user || !token) return;
    setIsSyncing(true);
    setSyncErrorMessage(null);

    try {
      const meetLink = await createMeetSpace(token);
      
      // Update Google Calendar event if synchronized
      if (task.googleEventId) {
        try {
          const updatedTaskPayload = {
            ...task,
            meetLink,
          };
          await updateCalendarEvent(updatedTaskPayload, token);
        } catch (calError) {
          console.error("Failed to update Google Calendar event with Meet link:", calError);
        }
      }

      // Update Firestore model
      const taskDocRef = doc(db, "tasks", task.id);
      await updateDoc(taskDocRef, {
        meetLink: meetLink,
        updatedAt: serverTimestamp(),
      });
    } catch (e: any) {
      console.error("Google Meet creation failed:", e);
      setSyncErrorMessage("Failed to create Google Meet space. Please check permissions.");
    } finally {
      setIsSyncing(false);
    }
  };

  // Action: Synchronize an existing task with Google Tasks
  const handleCreateGoogleTask = async (task: Task) => {
    if (!user || !token) return;
    setIsSyncing(true);
    setSyncErrorMessage(null);

    try {
      const googleTaskId = await createGoogleTask(task, token);

      const taskDocRef = doc(db, "tasks", task.id);
      await updateDoc(taskDocRef, {
        googleTaskId: googleTaskId,
        updatedAt: serverTimestamp(),
      });
    } catch (e: any) {
      console.error("Google Tasks sync failed:", e);
      setSyncErrorMessage("Failed to sync to Google Tasks. Please check permissions.");
    } finally {
      setIsSyncing(false);
    }
  };

  // Action: Toggle completion status
  const handleToggleComplete = async (task: Task) => {
    if (!user) return;
    setIsSyncing(true);
    setSyncErrorMessage(null);

    const updatedCompletedState = !task.completed;

    // Optional Google Calendar Update
    try {
      if (task.googleEventId && token) {
        const updatedTaskPayload = {
          ...task,
          completed: updatedCompletedState,
        };
        await updateCalendarEvent(updatedTaskPayload, token);
      }
    } catch (e) {
      console.error("Google Calendar Update failed:", e);
      setSyncErrorMessage("Failed to update status on Google Calendar, synced state cached.");
    }

    // Optional Google Tasks Update
    try {
      if (task.googleTaskId && token) {
        const updatedTaskPayload = {
          ...task,
          completed: updatedCompletedState,
        };
        await updateGoogleTask(updatedTaskPayload, token);
      }
    } catch (e) {
      console.error("Google Tasks Update failed:", e);
      setSyncErrorMessage("Failed to update status on Google Tasks, synced state cached.");
    }

    try {
      const taskDocRef = doc(db, "tasks", task.id);
      await updateDoc(taskDocRef, {
        completed: updatedCompletedState,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `tasks/${task.id}`);
    } finally {
      setIsSyncing(false);
    }
  };

  // Action: Trigger Deletion with a Custom Overlay confirmation dialog
  const handleDeleteTask = async (task: Task) => {
    setTaskToDelete(task);
  };

  // Action: Perform actual delete operation after user confirms in the custom dialog
  const performDeleteTask = async (task: Task) => {
    if (!user) return;
    setIsSyncing(true);
    setSyncErrorMessage(null);

    // 1. Delete on Google Calendar first
    if (task.googleEventId && token) {
      try {
        await deleteCalendarEvent(task.googleEventId, token);
      } catch (e) {
        console.error("Google Calendar Event Delete failed:", e);
        setSyncErrorMessage("Failed to remove from Google Calendar. Task removed locally.");
      }
    }

    // 2. Delete on Google Tasks
    if (task.googleTaskId && token) {
      try {
        await deleteGoogleTask(task.googleTaskId, token);
      } catch (e) {
        console.error("Google Tasks Delete failed:", e);
        setSyncErrorMessage("Failed to remove from Google Tasks. Task removed locally.");
      }
    }

    // 3. Delete on Firestore
    try {
      const taskDocRef = doc(db, "tasks", task.id);
      await deleteDoc(taskDocRef);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `tasks/${task.id}`);
    } finally {
      setIsSyncing(false);
      setTaskToDelete(null);
    }
  };

  // Local Sort Policy: Non-completed tasks with earlier due dates on top, then unscheduled tasks, completed tasks at the bottom.
  const sortedTasks = [...tasks].sort((a, b) => {
    if (a.completed !== b.completed) {
      return a.completed ? 1 : -1;
    }
    if (a.dueDate && b.dueDate) {
      return new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime();
    }
    if (a.dueDate) return -1;
    if (b.dueDate) return 1;

    // Fallback to local time (approximate client id parsing)
    return b.id.localeCompare(a.id);
  });

  const activeCount = tasks.filter((t) => !t.completed).length;

  // Render Login state
  if (!user) {
    return (
      <div className="flex min-h-screen flex-col justify-center bg-natural-bg px-6 py-12 antialiased">
        <div className="sm:mx-auto sm:w-full sm:max-w-md">
          {/* Minimalist Logo Icon */}
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-natural-accent text-white shadow-xs">
            <LayoutList className="h-6 w-6" />
          </div>
          <h2 className="mt-6 text-center text-3xl font-semibold tracking-tight text-natural-text-dark font-sans">
            Taskspace
          </h2>
          <p className="mt-2 text-center text-sm text-natural-text-secondary font-sans font-medium">
            Declutter your schedule. Automatically sync your tasks and deadlines
            straight to Google Calendar.
          </p>
        </div>

        <div className="mt-8 sm:mx-auto sm:w-full sm:max-w-md">
          <div className="flex flex-col items-center justify-center rounded-2xl bg-white px-8 py-10 border border-natural-border shadow-xs">
            {authChecking ? (
              <div className="flex flex-col items-center gap-2.5">
                <span className="h-6 w-6 animate-spin rounded-full border border-neutral-300 border-t-natural-accent" />
                <span className="text-xs text-natural-text-secondary font-mono">Authenticating...</span>
              </div>
            ) : (
              <GsiButton onClick={handleSignIn} />
            )}
          </div>
        </div>
      </div>
    );
  }

  // Formatting Today's date nicely in jetbrains mono
  const todayFormatted = new Date()
    .toLocaleDateString("en-US", {
      weekday: "long",
      month: "short",
      day: "numeric",
    })
    .toUpperCase();

  return (
    <div className="min-h-screen bg-natural-bg px-4 py-12 text-natural-text-primary antialiased font-sans">
      <div className="mx-auto max-w-xl">
        {/* Header Section */}
        <header className="mb-10 flex items-center justify-between pb-6 border-b border-natural-border">
          <div>
            <div className="font-mono text-[10px] tracking-widest text-[#A09489] font-bold">
              {todayFormatted}
            </div>
            <h1 className="mt-1 text-3xl font-light tracking-tight text-natural-text-dark">
              Taskspace.
            </h1>
          </div>

          <div id="user-profile-controls" className="flex items-center gap-3">
            {user.photoURL ? (
              <img
                src={user.photoURL}
                alt={user.displayName || "Avatar"}
                referrerPolicy="no-referrer"
                className="h-8 w-8 rounded-full border border-natural-border"
              />
            ) : (
              <div className="flex h-8 w-8 items-center justify-center rounded-full bg-natural-accent text-[10px] font-semibold text-white uppercase">
                {user.displayName?.charAt(0) || "U"}
              </div>
            )}
            <button
              id="logout-button"
              onClick={handleSignOut}
              title="Sign out"
              className="rounded-full p-2 text-natural-text-secondary transition-colors hover:bg-natural-accent-light hover:text-natural-accent"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Sync Reconnect Notification */}
        {!token ? (
          <div
            id="sync-paused-banner"
            className="mb-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 rounded-xl border border-natural-gold bg-[#F7F5F2] p-4"
          >
            <div>
              <p className="text-xs font-semibold text-natural-text-dark">
                Google Calendar sync is paused.
              </p>
              <p className="mt-0.5 text-[11px] text-natural-text-secondary">
                Log in again to grant permission for calendar auto-updates.
              </p>
            </div>
            <button
              id="sync-reconnect-btn"
              onClick={handleSignIn}
              className="flex items-center gap-1.5 rounded-lg bg-natural-accent px-3 py-1.5 text-[11px] font-semibold text-white transition-all hover:bg-natural-accent-hover"
            >
              <LayoutList className="h-3 w-3" />
              Reconnect Calendar
            </button>
          </div>
        ) : (
          <div className="mb-4 flex items-center justify-between text-natural-text-secondary">
            <div className="flex items-center gap-1.5">
              <CalendarCheck2 className="h-3.5 w-3.5 text-natural-accent" />
              <span className="font-mono text-[10px] text-natural-text-primary bg-natural-accent-light/55 px-3 py-1 rounded-full uppercase font-medium tracking-wide">
                Calendar sync active ({user.email})
              </span>
            </div>
            <div className="font-mono text-[10px] font-semibold tracking-wider">
              {activeCount} PENDING {activeCount === 1 ? "TASK" : "TASKS"}
            </div>
          </div>
        )}

        {/* Sync error notes */}
        {syncErrorMessage ? (
          <div className="mb-4 rounded-lg bg-red-50 p-2.5 text-xs text-red-600">
            {syncErrorMessage}
          </div>
        ) : null}

        {/* Insert task Form */}
        <TaskForm onAddTask={handleAddTask} isSyncing={isSyncing} />

        {/* Tasks Container */}
        <div id="tasks-list-container" className="rounded-2xl bg-white p-3 border border-natural-border shadow-xs">
          {loading ? (
            <div className="flex flex-col items-center justify-center py-12 gap-2 text-natural-text-secondary">
              <span className="h-5 w-5 animate-spin rounded-full border border-neutral-200 border-t-natural-accent" />
              <span className="font-mono text-[10px] tracking-wide">Retrieving task logs...</span>
            </div>
          ) : sortedTasks.length === 0 ? (
            <div className="py-12 text-center text-natural-text-secondary">
              <p className="text-sm font-medium text-natural-text-dark">Nothing scheduled yet.</p>
              <p className="mt-1 text-xs text-natural-text-secondary font-sans">
                Sit back, or type a deadline above to sync it.
              </p>
            </div>
          ) : (
            <div>
              {sortedTasks.map((task) => (
                <TaskItem
                  key={task.id}
                  task={task}
                  onToggleComplete={handleToggleComplete}
                  onDelete={handleDeleteTask}
                  onCreateMeet={handleCreateMeetSpace}
                  onCreateGoogleTask={handleCreateGoogleTask}
                  isSyncing={isSyncing}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Task Deletion Confirmation Dialog Component */}
      <AnimatePresence>
        {taskToDelete && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            {/* Backdrop */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setTaskToDelete(null)}
              className="absolute inset-0 bg-neutral-950/40 backdrop-blur-xs"
            />

            {/* Modal Box */}
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.15 }}
              className="relative w-full max-w-sm overflow-hidden rounded-2xl border border-natural-border bg-white p-6 shadow-xl"
            >
              <div className="flex items-start gap-4">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-red-50 text-red-600">
                  <AlertTriangle className="h-5 w-5" />
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-sm font-semibold text-natural-text-dark">
                    Delete Task
                  </h3>
                  <p className="mt-2 text-xs text-natural-text-primary leading-relaxed break-words">
                    Are you sure you want to delete <span className="font-semibold text-natural-text-dark">"{taskToDelete.title}"</span>?
                  </p>
                  {(taskToDelete.googleEventId || taskToDelete.googleTaskId) && (
                    <div className="mt-3 rounded-xl bg-natural-panel p-2.5 border border-natural-border/60">
                      <p className="font-mono text-[9px] uppercase tracking-wider font-bold text-natural-text-dark mb-1">
                        Workspace Sync Actions
                      </p>
                      <ul className="list-disc pl-3.5 text-[10px] text-natural-text-primary space-y-0.5">
                        {taskToDelete.googleEventId && (
                          <li>Remove associated event from Google Calendar</li>
                        )}
                        {taskToDelete.googleTaskId && (
                          <li>Delete synced task in Google Tasks</li>
                        )}
                      </ul>
                    </div>
                  )}
                </div>
              </div>

              <div className="mt-6 flex items-center justify-end gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setTaskToDelete(null)}
                  className="rounded-full border border-natural-border bg-white px-3.5 py-1.5 font-medium text-natural-text-primary transition-all hover:bg-neutral-50 active:scale-95 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => performDeleteTask(taskToDelete)}
                  disabled={isSyncing}
                  className="flex items-center gap-1 rounded-full bg-red-600 px-3.5 py-1.5 font-semibold text-white transition-all hover:bg-red-700 active:scale-95 disabled:bg-red-300 cursor-pointer"
                >
                  {isSyncing && (
                    <span className="h-3 w-3 animate-spin rounded-full border border-neutral-300 border-t-white" />
                  )}
                  Delete Task
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
