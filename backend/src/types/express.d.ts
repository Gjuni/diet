export interface AuthContext {
  userId: string;
  email: string;
  nickname: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}
