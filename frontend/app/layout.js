import "./globals.css";

export const metadata = {
  title: "Gesture Share",
  description: "Grab a file with your hand and throw it to a friend's screen",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
