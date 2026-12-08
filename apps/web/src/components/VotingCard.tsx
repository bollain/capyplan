
interface Props {
    value: number | string;
    isSelected: boolean;
    onClick: () => void;
}

export default function VotingCard({ value, isSelected, onClick }: Props) {
    return (
        <button
            type="button"
            aria-pressed={isSelected}
            onClick={onClick}
            className={`voting-card ${isSelected ? 'selected' : ''}`}
        >
            {value}
        </button>
    );
}
