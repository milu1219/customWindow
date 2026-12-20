import "./HelloWelcome.css";

interface HelloWelcomeProps {
  displayName?: string;
  onDismiss?: () => void;
}

/**
 * Compact pure black-and-white mini-notch overlay animating cursive lowercase "hello" + user name.
 */
export function HelloWelcome({ displayName, onDismiss }: HelloWelcomeProps) {
  return (
    <div
      className="hello-welcome"
      onClick={(e) => {
        if (onDismiss) {
          e.stopPropagation();
          onDismiss();
        }
      }}
      title="Nhấn để đóng"
    >
      <svg
        className="hello-welcome-svg"
        viewBox="0 0 108 42"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-label="hello"
      >
        <path
          className="hello-stroke"
          pathLength={1000}
          vectorEffect="non-scaling-stroke"
          d="M 10 26 C 17 22, 23 13, 21 8 C 19 5, 16 8, 15 19 L 13 33 C 16 25, 21 19, 25 20 C 28 21, 26 30, 29 33 C 33 34, 39 27, 42 22 C 44 19, 40 17, 37 21 C 34 25, 36 33, 42 33 C 48 33, 55 18, 57 9 C 58 6, 54 6, 52 16 C 50 27, 50 33, 55 33 C 61 33, 68 18, 70 9 C 71 6, 67 6, 65 16 C 63 27, 63 33, 69 33 C 73 33, 76 28, 78 24 C 81 19, 88 19, 90 24 C 92 29, 87 34, 81 33 C 76 32, 75 24, 80 20 C 84 18, 88 22, 91 25 C 93 27, 97 26, 100 23"
        />
      </svg>
      {displayName ? (
        <div className="hello-welcome-name">{displayName}</div>
      ) : null}
    </div>
  );
}
